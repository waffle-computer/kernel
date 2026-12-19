import type { ServedPipe } from "./protocol.js"
import type { PipeRing } from "../../core/filesystem.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../../core/rights.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import { ProcessError } from "../../core/control/errors.js"
import {
  PipeErrno,
  type PipeEndpoint,
  type PipeReservation,
  type PipeSharedHandle,
} from "../../proc/pipes.js"
import { KERNEL_FIFO_HOLDER_PID } from "../../proc/identity.js"
import type { PipeEpollReadiness } from "../../proc/pipe/epoll.js"
import { SharedPipe } from "../../proc/pipe/shared-pipe.js"
import type { FifoPipe, FifoReservation } from "../kernel/fifo.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import { notify, waitChanged } from "../../proc/pipe/control.js"
import {
  HeldEndpointKind,
  type HeldPipeRing,
  type PipeEndRetirement,
} from "../kernel/endpoint-holds.js"
import { allocateDescriptionId } from "../kernel/ofd.js"
import {
  ENDPOINT_POLL_NBYTES_SHIFT,
  EndpointIoOp,
  EndpointReadiness,
} from "../transport/lane-layout.js"

/** Where the kernel maps the pipes whose rings it holds: the page that attached them. */
export interface PipeRingSource {
  /**
   * The pipe's shared state, once the root of fs context `installer`, which installed an end of
   * it, attached it; `undefined` once nothing serves it.
   */
  map(pipeId: string, installer: number): Promise<ServedPipe | undefined>
  /**
   * Release the reference `reservation` names, which fs context `installer` installed, without
   * mapping its pipe here. A missing pipe returns `undefined`. A refusal or a lost page rejects.
   */
  release(reservation: PipeReservation, installer: number): Promise<true | undefined>
  /** The kernel no longer maps the pipe. */
  unmap(pipeId: string): void
}

interface PipeTargetEnd {
  readonly ring: PipeRing
  readonly direction: PipeDirection
  /**
   * The user of the pipe's mapping the target relays for: a table's hold of the end
   * (`HeldPipeRing.holdId`), or a FIFO's node. A parent and the child it spawned share the end's
   * description but hold it apart, so one's last close never unmaps the other's.
   */
  readonly user: bigint
}

/** An end a lane installed, whose pipe is mapped on first use. */
export interface InstalledPipeTarget extends PipeTargetEnd {
  /** The fs context whose lane installed the end. */
  readonly installer: number
  readonly adopted?: undefined
}

/**
 * An end of a pipe adopted for `user` (a FIFO's node), never mapped on use: once that user ended,
 * the target fails closed.
 */
interface AdoptedPipeTarget extends PipeTargetEnd {
  readonly adopted: true
}

/** A held pipe end a relayed transfer goes to. */
export type PipeRelayTarget = InstalledPipeTarget | AdoptedPipeTarget

/** An `ENDPOINT_IO` reply: `res`, and how many bytes of the reply payload it filled. */
export interface RelayReply {
  readonly res: bigint
  readonly replyBytes: number
  readonly replyFlags?: number
}

/** The kernel could not release a pipe ring reference. */
class PipeRingFault extends Error {
  constructor(pipeId: string, cause?: unknown) {
    const reason = cause instanceof Error ? `: ${cause.message}` : ""
    super(
      `Pipe ${pipeId} is not served to the kernel, so a ring reference it holds leaked${reason}`,
      { cause },
    )
    this.name = "PipeRingFault"
  }
}

interface MappedPipe {
  handle?: ServedPipe
  readonly pipe: Promise<SharedPipe | undefined>
  /** Why the page could not answer. Absent when it answered that it does not serve the pipe. */
  failure?: unknown
  /** Holds and FIFO nodes that may still relay through or release by this mapping. */
  readonly users: Set<bigint>
}

interface WakePump {
  readonly wake: Int32Array
  readonly buffer: SharedArrayBuffer
  readonly byteOffset: number
  readonly subscribers: Set<EpollPipeWatch>
  stopped: boolean
}

interface EpollPipeWatch {
  stopped: boolean
  onWake: ((mask: number) => void) | undefined
  readonly hideHangup: (() => boolean) | undefined
  readonly ownedUsers: bigint[]
  readonly pumps: WakePump[]
  readPipe?: SharedPipe | undefined
  writePipe?: SharedPipe | undefined
  readonly rights: bigint
  lastState?: PipeEpollReadiness | undefined
}

function epollReadinessEqual(a: PipeEpollReadiness, b: PipeEpollReadiness): boolean {
  return (
    a.mask === b.mask && a.inSeq === b.inSeq && a.outSeq === b.outSeq && a.errHupSeq === b.errHupSeq
  )
}

/**
 * The kernel's side of the endpoint relay: it maps the pipes whose rings it holds for lanes,
 * moves bytes for a lane whose realm cannot map them, reserves a spawn child's or exec successor's
 * own reference, and releases a retired end's reference. A pipe is mapped on first need and
 * unmapped once no hold that touched it remains. The page checks the installer of each map it is
 * asked for, so holds that name a pipe the kernel already maps share that mapping, and a refused
 * map is asked again.
 */
export class PipeRingRelay {
  private readonly pipes = new Map<string, MappedPipe>()
  private readonly users = new Map<bigint, string>()
  private readonly epollWatches = new Map<bigint, EpollPipeWatch>()
  private readonly wakePumps = new Map<SharedArrayBuffer, Map<number, WakePump>>()

  constructor(private readonly source: PipeRingSource) {}

  /** Pipes the relay maps now. */
  get mapped(): number {
    return this.pipes.size
  }

  /** Only borrow a mapping this hold already acquired. Never add a new user. */
  mappedHandle(user: bigint): ServedPipe | undefined {
    const pipeId = this.users.get(user)
    return pipeId === undefined ? undefined : this.pipes.get(pipeId)?.handle
  }

  /**
   * Adopt the pipe ring(s) for an epoll-watched `PIPE_END` OFD (retaining the root mapping charge
   * while watched) and subscribe to the shared per-wake-word `Atomics.waitAsync` pump forwarding
   * ONLY real state transitions to `onWake(mask)`.
   */
  async watchPipeEpoll(
    watchId: bigint,
    targets: readonly PipeRelayTarget[],
    onWake: (mask: number) => void,
    hideHangup?: () => boolean,
  ): Promise<boolean> {
    if (this.epollWatches.has(watchId)) return true
    let rights = 0n
    for (const target of targets) {
      rights |= target.direction === PipeDirection.READ ? RIGHT_FD_READ : RIGHT_FD_WRITE
    }
    const watch: EpollPipeWatch = {
      stopped: false,
      onWake,
      hideHangup,
      ownedUsers: [],
      pumps: [],
      rights,
    }
    this.epollWatches.set(watchId, watch)
    const wakeWords: Int32Array[] = []
    for (const target of targets) {
      let pipe: SharedPipe | undefined
      if (target.adopted) {
        pipe = await this.adopted(target.user)
      } else {
        const userId = allocateDescriptionId()
        watch.ownedUsers.push(userId)
        pipe = await this.use({ ...target, user: userId })
      }
      if (watch.stopped) {
        this.cleanupWatchUsers(watch)
        return false
      }
      if (!pipe) continue
      if (target.direction === PipeDirection.READ) watch.readPipe = pipe
      else watch.writePipe = pipe
      wakeWords.push(pipe.wake)
    }
    if (!watch.readPipe && !watch.writePipe) {
      this.epollWatches.delete(watchId)
      this.cleanupWatchUsers(watch)
      return false
    }
    for (const word of wakeWords) {
      this.subscribeWakePump(word, watch)
    }
    watch.lastState = this.snapshotWatchState(watch, hideHangup?.() ?? false)
    return true
  }

  /** Stop the epoll watch for `watchId`, detach its wake pumps, and release any adopted mapping. */
  unwatchPipeEpoll(watchId: bigint): void {
    const watch = this.epollWatches.get(watchId)
    if (!watch) return
    this.epollWatches.delete(watchId)
    watch.stopped = true
    watch.onWake = undefined
    watch.readPipe = undefined
    watch.writePipe = undefined
    watch.lastState = undefined
    while (watch.pumps.length > 0) {
      this.unsubscribeWakePump(watch.pumps.pop()!, watch)
    }
    this.cleanupWatchUsers(watch)
  }

  /** Synchronously read keyed `epoll` readiness for a watched pipe or FIFO OFD. */
  readPipeEpoll(watchId: bigint, hideHangup: boolean): PipeEpollReadiness | undefined {
    const watch = this.epollWatches.get(watchId)
    if (!watch || watch.stopped) return undefined
    return this.snapshotWatchState(watch, hideHangup)
  }

  private snapshotWatchState(
    watch: EpollPipeWatch,
    hideHangup: boolean,
  ): PipeEpollReadiness | undefined {
    const fifo = { hideHangup }
    if (watch.readPipe && watch.writePipe && watch.readPipe === watch.writePipe) {
      return watch.readPipe.epollState(watch.rights, fifo)
    }
    if (watch.readPipe && !watch.writePipe) {
      return watch.readPipe.epollState(watch.rights & RIGHT_FD_READ, fifo)
    }
    if (watch.writePipe && !watch.readPipe) {
      return watch.writePipe.epollState(watch.rights & RIGHT_FD_WRITE, fifo)
    }
    if (!watch.readPipe || !watch.writePipe) return undefined
    const r = watch.readPipe.epollState(watch.rights & RIGHT_FD_READ, fifo)
    const w = watch.writePipe.epollState(watch.rights & RIGHT_FD_WRITE, fifo)
    return {
      mask: r.mask | (w.mask & PollEvent.POLLOUT),
      inSeq: r.inSeq,
      outSeq: w.outSeq,
      errHupSeq: r.errHupSeq ^ w.errHupSeq,
    }
  }

  private subscribeWakePump(word: Int32Array, watch: EpollPipeWatch): void {
    const buffer = word.buffer as SharedArrayBuffer
    const byteOffset = word.byteOffset
    let byOffset = this.wakePumps.get(buffer)
    if (!byOffset) {
      byOffset = new Map()
      this.wakePumps.set(buffer, byOffset)
    }
    let pump = byOffset.get(byteOffset)
    let created = false
    if (!pump || pump.stopped) {
      pump = { wake: word, buffer, byteOffset, subscribers: new Set(), stopped: false }
      byOffset.set(byteOffset, pump)
      created = true
    }
    if (!pump.subscribers.has(watch)) {
      pump.subscribers.add(watch)
      watch.pumps.push(pump)
    }
    if (created) void this.runWakePump(pump)
  }

  private unsubscribeWakePump(pump: WakePump, watch: EpollPipeWatch): void {
    pump.subscribers.delete(watch)
    if (pump.subscribers.size > 0 || pump.stopped) return
    pump.stopped = true
    const byOffset = this.wakePumps.get(pump.buffer)
    if (byOffset?.get(pump.byteOffset) === pump) {
      byOffset.delete(pump.byteOffset)
      if (byOffset.size === 0) this.wakePumps.delete(pump.buffer)
    }
    // Wake the single parked `Atomics.waitAsync` waiter so it exits immediately and leaks nothing.
    notify(pump.wake)
  }

  private cleanupWatchUsers(watch: EpollPipeWatch): void {
    while (watch.ownedUsers.length > 0) {
      this.ended(watch.ownedUsers.pop()!)
    }
  }

  private notifyWatchIfChanged(watch: EpollPipeWatch): void {
    const next = this.snapshotWatchState(watch, watch.hideHangup?.() ?? false)
    if (!next) return
    if (watch.lastState && epollReadinessEqual(watch.lastState, next)) return
    watch.lastState = next
    if (next.mask !== 0) {
      watch.onWake?.(next.mask)
    }
  }

  private async runWakePump(pump: WakePump): Promise<void> {
    let seq = Atomics.load(pump.wake, 0)
    while (!pump.stopped && pump.subscribers.size > 0) {
      await waitChanged(pump.wake, seq)
      if (pump.stopped || pump.subscribers.size === 0) return
      // Capture seq BEFORE scanning subscribers so writes arriving during the scan or
      // inside a wake callback advance pump.wake past seq and trigger an immediate rescan.
      seq = Atomics.load(pump.wake, 0)
      for (const watch of Array.from(pump.subscribers)) {
        if (watch.stopped) continue
        this.notifyWatchIfChanged(watch)
      }
    }
  }

  /** One nonblocking transfer on `target`'s ring. */
  async serve(
    target: PipeRelayTarget,
    op: number,
    request: Uint8Array,
    count: number,
    reply: Uint8Array,
  ): Promise<RelayReply> {
    const pipe = await (target.adopted ? this.adopted(target.user) : this.use(target))
    if (!this.mappedBy(target.user, pipe))
      throw new VfsErrnoError(Errno.ENOTSUP, "The pipe is not served to the kernel")
    const fifo = target.adopted === true
    return transfer(pipe.view(pipeReservation(target)), op, request, count, reply, fifo)
  }

  /**
   * Release a retired end's ring reference once nothing pins the end. A page that answers that it
   * has no such pipe leaves nothing to release. Rejects when the page could not answer or refused,
   * so the reference could not be released.
   */
  retire(retirement: PipeEndRetirement): Promise<void> {
    return this.release(retirement)
  }

  /**
   * One more reference on `source`'s pipe for process `pid`, in `source`'s direction, for the new
   * hold `user`: map the pipe under `source`'s installer, then reserve. `user` then shares the
   * mapping until it ends. `undefined` when the page answers that it does not serve the pipe.
   * Rejects when it could not answer, and with the kernel's errno when `pid` cannot reserve on the
   * pipe. Each of these ends `user` first.
   */
  async reserve(
    source: Omit<InstalledPipeTarget, "user">,
    pid: number,
    user: bigint,
  ): Promise<Omit<PipeRing, "directoryWake"> | undefined> {
    const mapped = this.mapping({ ...source, user })
    const pipe = await mapped.pipe
    if (!pipe) {
      this.ended(user)
      if (mapped.failure !== undefined) throw mapped.failure
      return undefined
    }
    try {
      if (!this.mappedBy(user, pipe))
        throw new VfsErrnoError(Errno.ENOTSUP, "The pipe is not served to the kernel")
      const reservation = pipe.reserve(pid, source.direction)
      return {
        pipeId: reservation.pipeId,
        pid: reservation.pid,
        slot: reservation.slot,
        incarnation: reservation.incarnation,
      }
    } catch (error) {
      this.ended(user)
      throw reserveError(error)
    }
  }

  /**
   * Map pipe `handle`, which the page made for the kernel, for `user` alone: a FIFO's node, whose
   * ends' reservations it releases through `releaseHeld` and which ends the mapping itself.
   */
  adoptFifo(handle: PipeSharedHandle, user: bigint): FifoPipe {
    const pipe = new SharedPipe(handle)
    this.adopt(pipe, [user])
    return fifoPipe(pipe)
  }

  private adopt(pipe: SharedPipe, users: readonly bigint[]) {
    this.pipes.set(pipe.id, { pipe: Promise.resolve(pipe), users: new Set(users) })
    for (const user of users) this.users.set(user, pipe.id)
  }

  /** Publish both ends at once. Until adoption the page can dispose the entire pipe on failure. */
  adoptServicePipe(handle: PipeSharedHandle): readonly [HeldPipeRing, HeldPipeRing] {
    const pipe = new SharedPipe(handle)
    const hold = (direction: PipeDirection): HeldPipeRing => ({
      ...ringBinding(pipe.reserve(KERNEL_FIFO_HOLDER_PID, direction)),
      installer: KERNEL_FIFO_HOLDER_PID,
      kind: HeldEndpointKind.PIPE_RING,
      kernelOwned: true,
      holdId: allocateDescriptionId(),
    })
    const reader = hold(PipeDirection.READ)
    const writer = hold(PipeDirection.WRITE)
    this.adopt(pipe, [reader.holdId, writer.holdId])
    return [reader, writer]
  }

  /** Retry only on EAGAIN. An abort wakes the actual atomic wait, leaving no orphan waiter. */
  async serviceIO(
    target: PipeRelayTarget,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<number> {
    const pipe = await this.adopted(target.user)
    if (signal.aborted) throw new VfsErrnoError(Errno.ECANCELED, "Pipe transfer canceled")
    if (!pipe) throw new VfsErrnoError(Errno.EBADF, "Pipe mapping ended")
    const end = pipe.view(pipeReservation(target))
    const fifo = target.adopted === true
    const wake = () => notify(end.notification)
    signal.addEventListener("abort", wake, { once: true })
    try {
      for (;;) {
        if (signal.aborted) throw new VfsErrnoError(Errno.ECANCELED, "Pipe transfer canceled")
        const observed = Atomics.load(end.notification, 0)
        const result =
          target.direction === PipeDirection.READ
            ? Number(read(end, bytes, bytes.byteLength, fifo).res)
            : end.tryWrite([bytes])
        if (result >= 0) return result
        if (result !== -PipeErrno.AGAIN)
          throw new VfsErrnoError(KERNEL_ERRNO[-result] ?? Errno.EIO, "Pipe transfer failed")
        await waitChanged(end.notification, observed)
      }
    } finally {
      signal.removeEventListener("abort", wake)
    }
  }

  /**
   * Release `reservation` on the pipe `user` adopted once nothing pins its end. It never ends
   * `user`, whose other reservations may still hold the pipe. Rejects when `user` maps nothing,
   * so the reference could not be released.
   */
  async releaseHeld(
    user: bigint,
    reservation: FifoReservation,
    unpinned: Promise<void>,
  ): Promise<void> {
    const pipe = await this.adopted(user)
    if (!pipe) throw new PipeRingFault(reservation.ring.pipeId)
    await unpinned
    pipe.release(pipeReservation(reservation))
  }

  /**
   * Whether `user` still maps `pipe`. Checked after a wait, in the turn that touches the pipe: once
   * it is unmapped, its buffer may serve another pipe.
   */
  private mappedBy(user: bigint, pipe: SharedPipe | undefined): pipe is SharedPipe {
    return pipe !== undefined && this.users.get(user) === pipe.id && this.pipes.has(pipe.id)
  }

  /** The pipe `user` adopted, while it maps it. */
  private adopted(user: bigint): Promise<SharedPipe | undefined> {
    const pipeId = this.users.get(user)
    return (
      (pipeId === undefined ? undefined : this.pipes.get(pipeId)?.pipe) ??
      Promise.resolve(undefined)
    )
  }

  /** The kernel no longer holds `user`'s ring. */
  ended(user: bigint): void {
    const pipeId = this.users.get(user)
    if (pipeId === undefined) return
    this.users.delete(user)
    const mapped = this.pipes.get(pipeId)
    mapped?.users.delete(user)
    if (!mapped || mapped.users.size > 0) return
    this.pipes.delete(pipeId)
    this.source.unmap(pipeId)
  }

  private async release(retirement: PipeEndRetirement): Promise<void> {
    const { ring, installer, pinned } = retirement
    // The page releases the end of a pipe it alone maps: an answer that carries the pipe's shared
    // buffer takes far longer to arrive. A pinned end maps it, for the page may stop serving it
    // before the operation ends.
    if (!pinned && !this.pipes.has(ring.pipeId)) {
      try {
        await this.source.release(pipeReservation(retirement), installer)
      } catch (error) {
        throw new PipeRingFault(ring.pipeId, error)
      }
      return
    }
    try {
      const mapped = this.mapping({ ...retirement, user: retirement.holdId })
      const pipe = await mapped.pipe
      if (mapped.failure !== undefined)
        throw new PipeRingFault(retirement.ring.pipeId, mapped.failure)
      if (!pipe) return
      await retirement.unpinned
      if (!this.mappedBy(retirement.holdId, pipe)) throw new PipeRingFault(retirement.ring.pipeId)
      pipe.release(pipeReservation(retirement))
    } finally {
      this.ended(retirement.holdId)
    }
  }

  /** The pipe of `target`, or `undefined` when the page refused it or failed to answer. */
  private use(target: InstalledPipeTarget): Promise<SharedPipe | undefined> {
    return this.mapping(target).pipe
  }

  private mapping({ ring, user, installer }: InstalledPipeTarget): MappedPipe {
    const pipeId = ring.pipeId
    const mapped = this.pipes.get(pipeId) ?? this.map(pipeId, installer)
    mapped.users.add(user)
    this.users.set(user, pipeId)
    return mapped
  }

  /**
   * Ask the page for pipe `pipeId` on behalf of `installer`. A mapping it serves is shared by every
   * hold that names the pipe until the last one ends. A refusal or a failure answers only the
   * holds already waiting on it and is not kept: the page refuses an installer, not a pipe, so the
   * next hold that names the pipe asks again.
   */
  private map(pipeId: string, installer: number): MappedPipe {
    const users = new Set<bigint>()
    const refused = () => {
      this.refused(pipeId, users)
      return undefined
    }
    const adopt = (handle: ServedPipe | undefined) => {
      if (!handle) return refused()
      const pipe = new SharedPipe(handle)
      mapped.handle = handle
      return pipe
    }
    const fail = (error: unknown) => {
      mapped.failure = error
      return refused()
    }
    const pipe = this.source.map(pipeId, installer).then(adopt).catch(fail)
    const mapped: MappedPipe = { pipe, users }
    this.pipes.set(pipeId, mapped)
    return mapped
  }

  /** Forget the refused mapping whose holds are `users`, if it is still the current one. */
  private refused(pipeId: string, users: Set<bigint>): void {
    if (this.pipes.get(pipeId)?.users !== users) return
    this.pipes.delete(pipeId)
    for (const user of users) this.users.delete(user)
  }
}

/**
 * A read of up to `asked` bytes into `into`, which may hold fewer. Linux's `pipe_read` returns 0 only
 * with no writers and no bytes left, so a FIFO read that meets an earlier writer's end of file after
 * another one opened waits for the relay.
 */
function read(end: PipeEndpoint, into: Uint8Array, asked: number, fifo: boolean): RelayReply {
  const result = end.tryRead([into], asked)
  if (result !== 0 || !fifo || into.byteLength === 0 || !end.resumesAfterEnd(into.byteLength))
    return { res: BigInt(result), replyBytes: Math.max(result, 0) }
  return { res: BigInt(-PipeErrno.AGAIN), replyBytes: 0 }
}

function transfer(
  end: PipeEndpoint,
  op: number,
  request: Uint8Array,
  count: number,
  reply: Uint8Array,
  fifo: boolean,
): RelayReply {
  if (op === EndpointIoOp.READ) return read(end, reply.subarray(0, count), count, fifo)
  if (op === EndpointIoOp.WRITE) return { res: BigInt(end.tryWrite([request])), replyBytes: 0 }
  if (op === EndpointIoOp.UNREAD) return { res: BigInt(end.unreadBytes()), replyBytes: 0 }
  if (op !== EndpointIoOp.POLL) throw new VfsErrnoError(Errno.EINVAL, `Unknown relay op ${op}`)
  const state = end.readiness()
  let bits = 0
  if (state.readable) bits |= EndpointReadiness.READABLE
  if (state.writable) bits |= EndpointReadiness.WRITABLE
  if (state.hangup) bits |= EndpointReadiness.HANGUP
  return {
    res: BigInt(bits) | (BigInt(state.nbytes ?? 0) << ENDPOINT_POLL_NBYTES_SHIFT),
    replyBytes: 0,
  }
}

/** The pipe's reservation for `ring`, reserved in `direction`. */
export function pipeReservation({
  ring,
  direction,
}: {
  readonly ring: PipeRing
  readonly direction: PipeDirection
}): PipeReservation {
  return {
    pipeId: ring.pipeId,
    pid: ring.pid,
    mode: direction,
    slot: ring.slot,
    incarnation: ring.incarnation,
  }
}

/** `pipe` as a FIFO's node reserves on it: every reservation is the kernel FIFO holder's. */
export function fifoPipe(pipe: SharedPipe): FifoPipe {
  return {
    get closed() {
      return pipe.closed
    },
    present: (direction) => pipe.holderPresent(KERNEL_FIFO_HOLDER_PID, direction),
    async reserve(direction, signal) {
      try {
        const reservation = await pipe.reopenHolderSlot(KERNEL_FIFO_HOLDER_PID, direction, signal)
        return reservation && ringBinding(reservation)
      } catch (error) {
        throw kernelError(error)
      }
    },
    release: (reservation) => pipe.release(pipeReservation(reservation)),
  }
}

/** The kernel's errno for each refusal the pipe layer reports in WASI numbering. */
const KERNEL_ERRNO: Readonly<Record<number, ErrnoCode>> = {
  [PipeErrno.AGAIN]: Errno.EAGAIN,
  [PipeErrno.BADF]: Errno.EBADF,
  [PipeErrno.INTR]: Errno.EINTR,
  [PipeErrno.INVAL]: Errno.EINVAL,
  [PipeErrno.NFILE]: Errno.ENFILE,
  [PipeErrno.PIPE]: Errno.EPIPE,
}

/** A pipe-layer refusal (the holder's slot or the registry ran out: `ENFILE`) as the kernel's. */
function kernelError(error: unknown): unknown {
  if (!(error instanceof ProcessError)) return error
  return new VfsErrnoError(KERNEL_ERRNO[error.errno] ?? Errno.EIO, error.message)
}

/**
 * A refused reservation as the kernel's errno: a pipe-layer refusal by its own errno, and a pid
 * the pipe no longer admits (revoked, or a malformed one) as `EBADF`, as the process owner refuses
 * a spawn's pipe end it cannot reserve for the child.
 */
function reserveError(error: unknown): unknown {
  if (error instanceof VfsErrnoError || error instanceof ProcessError) return kernelError(error)
  const message = error instanceof Error ? error.message : String(error)
  return new VfsErrnoError(Errno.EBADF, message)
}

function ringBinding(reservation: PipeReservation): FifoReservation {
  return {
    ring: {
      pipeId: reservation.pipeId,
      pid: reservation.pid,
      slot: reservation.slot,
      incarnation: reservation.incarnation,
      directoryWake: false,
    },
    direction: reservation.mode,
  }
}
