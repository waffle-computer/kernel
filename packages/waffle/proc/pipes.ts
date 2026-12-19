import {
  cryptoRandomUUID,
  objectFreeze,
  objectHasOwn,
  scheduleTimeout,
  arrayFrom,
  isSharedArrayBuffer,
  Int32ArrayConstructor,
  NumberConstructor,
  numberIsInteger,
  mathMax,
  mathMin,
  mathAbs,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsOr,
  atomicsStore,
  atomicsWait,
  workerWrites,
  typedArrayBuffer,
  pipePause,
  typedArrayLength,
} from "./intrinsics.ts"
import type { HoldWhile, Readiness, Stream } from "../core/descriptors.js"
import type { KernelEndpoint } from "../core/filesystem.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection, SlotKind } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { pipePollState } from "../core/wasi/poll-state.js"
import { PipeDelivery } from "./pipe/delivery.js"
import { ProcessError } from "./types.js"
import {
  clearPipeReservation,
  enterPipeReservation,
  pipeReservationOwner,
  requireBootstrapClaim,
  type BootstrapClaimed,
} from "../core/control/bootstrap-claim.ts"
import {
  ENDPOINT_CELL_BYTES,
  HANDOFF_STEP,
  NO_DEMAND,
  NO_STAGED,
  PIPE_CLOSED_GENERATION,
  PipeControl,
  PipeErrno,
  PipeFlag,
  PipeLifetime,
  PipeMode,
  PipeReaders,
  RING_UNOWNED,
  RingRefs,
  defaultPipeWake,
  waitChanged,
  notify,
  allocatePipeBuffer,
  validLimit,
} from "./pipe/control.js"
import { high, low, recordCounter } from "./pipe/cursor-word.js"
import {
  type PipePublicationRegistry,
  attachPipePublicationRegistry,
  type PipePublicationRegistryHandle,
} from "./pipe/registry.js"
import {
  HEADER,
  HELD_LESS,
  EPOCH_NEEDS_SWEEP,
  LAST_INCARNATION,
  RECLAIMING,
  Section,
  incarnationOf,
  activeSections,
  Ring,
  RingBindKind,
  checkPipeLayout,
  length,
  WholeWrite,
  pipeLayout,
  pipeSpace,
  stampPipeLayout,
} from "./pipe/ring.js"
import { PipeSources } from "./pipe/source.js"
import { blockOnPipe } from "./pipe/blocking.js"
import { availableBytes, ringFind, ringForEach, ringReduce, ringSome } from "./pipe/ring-list.js"

export { PipeErrno } from "./pipe/control.js"
export {
  PipePublicationRegistry,
  attachPipePublicationRegistry,
  type PipePublicationRegistryHandle,
} from "./pipe/registry.js"
export {
  pipeLayoutOf,
  pipeReservationBytes,
  pipeRingOffset,
  pipeSharedPagesInUse,
  type PipeLayout,
  type PoolLayout,
} from "./pipe/ring.js"

export interface PipeOptions extends BootstrapClaimed {
  /**
   * Bytes of one ring. A process has one in each direction, and takes another only if its last
   * release closed that one and it cannot be reopened yet. Must be a power of two.
   */
  capacity?: number
  maxWriters?: number
  maxReaders?: number
  /** Share this word across a process service so one poll can wait on unrelated descriptors. */
  wake?: Int32Array
  /** Worker-created pipes leave relay ownership to the supervisor. */
  relay?: "auto" | "manual"
  /** Service-wide canonical cursors let an authorized killer revoke unknown descendant pipes. */
  registry?: PipePublicationRegistry
  /** Supervisor lifecycle callback after every reference/reservation is gone. */
  onClosed?(): void
  /** Guest stop/fatal check run before blocking in `PipeEndpoint.read`/`write`. */
  checkActive?(): void
  /** Nonconsuming signal-pending probe; interrupts blocking pipe read/write with `-EINTR`. */
  interrupted?(): boolean
  /** True when `wake` is the process directory wake word notified on job stop. */
  sharedDirectoryWake?: boolean
  /** Realm-local accounting hook. Never placed in cloneable endpoint handles. */
  allocateShared?: (length: number) => SharedArrayBuffer
  /**
   * Only this realm maps the pipe, so no page serves it to the kernel: its ends hand the kernel
   * no ring and release their own references on close.
   */
  realmLocal?: boolean
  /** How an automatic relay yields one task after its own progress. Defaults to
   * setTimeout(0), which browsers clamp to 4 ms when nested; page relays pass a
   * message-channel yield so a pipeline is not paced at 4 ms per write. */
  relayYield?: () => Promise<void>
  /**
   * Writers may return after every writer has closed, as on a FIFO: the relay restarts a held
   * reader's stopped delivery when one does. Without it, a stopped delivery is final.
   */
  reopenable?: boolean
}
/** Structured-cloneable capability. Transfer preserves one reference; forProcess/duplicate
 * reserve new references. Slot incarnations fence supported operations after reuse.
 */
export interface PipeEndpointHandle extends BootstrapClaimed {
  /** SAB wrappers change identity when cloned; this stable id identifies the underlying pipe. */
  id: string
  buffer: SharedArrayBuffer
  capacity: number
  maxWriters: number
  maxReaders: number
  wake: Int32Array
  pid: number
  mode: PipeDirection
  slot: number
  incarnation: number
  lifetime: SharedArrayBuffer
  /** Shared by every inherited/duplicated reference to this open description. */
  fdflags: SharedArrayBuffer
  /** Stable open-description id minted once per new `fdflags` cell and preserved on transfer. */
  descriptionId?: string
  registry?: PipePublicationRegistryHandle
}

/**
 * One reference a spawn reserved on the child's ring before the child has a lifetime cell.
 * Plain data, so it crosses realms; whoever holds it consumes it once, by bind or release.
 */
export interface PipeReservation {
  readonly pipeId: string
  readonly pid: number
  readonly mode: PipeDirection
  readonly slot: number
  readonly incarnation: number
}
/** What every endpoint of one pipe shares: enough to reserve, bind and release its ends. */
export type PipeSharedHandle = Pick<
  PipeEndpointHandle,
  "id" | "buffer" | "capacity" | "maxWriters" | "maxReaders" | "wake" | "registry"
>

/** `PipeState.reserveHolder`: the home slot refuses a reopen for now; wait and try again. */
export const REOPEN_REFUSED: unique symbol = Symbol("reopen refused")

/** What a reader finds in a pipe: its unread bytes, and whether every writer has closed. */
interface PipeContents {
  readonly nbytes: number
  readonly ended: boolean
}
const DISPOSED_CONTENTS: PipeContents = objectFreeze({ nbytes: -1, ended: true })

function openWriter(ring: Ring): boolean {
  return ring.owner !== RING_UNOWNED && !ring.closed
}

/** Longest single sleep, in milliseconds, of a reader waiting for a relay handoff to end. The
 * handoff's end notifies the generation word, so this only bounds one wait, not the scan. */
const HANDOFF_WAIT = 1
/** False once `Atomics.wait` has refused to block this thread (a browser page): such a reader
 * spins on the generation word instead. */
let handoffWaits = true
/** Let the relay handoff that left the generation word at `seen` finish. */
function awaitHandoff(generation: Int32Array, seen: number): void {
  if (!handoffWaits) return
  try {
    atomicsWait(generation, 0, seen, HANDOFF_WAIT)
  } catch (error) {
    // A supervised Worker can block. A failed resume is an image unwind.
    if (workerWrites) throw error
    handoffWaits = false
  }
}

const PIPE_CLOSED_GEN_MASK = 0x00ff_ffff
const PIPE_CLOSED_GEN_SHIFT = 5
const PipeClosedBit = {
  DISPOSED: 1,
  EOF: 2,
  READER_HANGUP: 4,
  HAS_READERS: 8,
  /** Every writer closed and the relay has nothing left to deliver. */
  DRAINED: 16,
  HIDE_HANGUP: 0x1000_0000,
} as const

/**
 * One pipe's rings, reservations and relay state over its shared buffer: what its endpoints, its
 * controller and every `SharedPipe` view of it read and change.
 */
export class PipeState {
  readonly control: Int32Array
  readonly handoff: Int32Array
  readonly sources: PipeSources
  readonly writers: Ring[]
  readonly readers: Ring[]
  readonly capacity: number
  readonly maxWriters: number
  readonly maxReaders: number
  readonly buffer: SharedArrayBuffer
  readonly id: string
  readonly wake: Int32Array
  readonly registry?: PipePublicationRegistry
  private readonly bootstrap?: Int32Array
  readonly reservationOwner: number
  private lastReader = 0
  private lastWriter?: Ring
  /** The last `writableEdges`, and whether the next writable scan is one whatever happened. */
  private readonly writeEdge = { count: 0, due: false, attempts: 0, consumed: 0 }
  readonly checkActive?: () => void
  readonly interrupted?: () => boolean
  readonly sharedDirectoryWake: boolean
  /** `PipeOptions.realmLocal`. */
  realmLocal = false
  constructor(
    handle: Pick<
      PipeEndpointHandle,
      | "id"
      | "buffer"
      | "capacity"
      | "maxWriters"
      | "maxReaders"
      | "wake"
      | "registry"
      | "bootstrapClaim"
    >,
    private readonly allocateShared: (length: number) => SharedArrayBuffer = allocatePipeBuffer,
    checkActive?: () => void,
    sharedDirectoryWake = false,
    interrupted?: () => boolean,
  ) {
    this.checkActive = checkActive
    this.interrupted = interrupted
    this.sharedDirectoryWake = sharedDirectoryWake
    // A handle a bootstrap carried enters no pipe section once the broker retired its image.
    requireBootstrapClaim(handle)
    if (handle.bootstrapClaim) this.bootstrap = new Int32ArrayConstructor(handle.bootstrapClaim)
    this.reservationOwner = pipeReservationOwner(this.bootstrap)
    checkPipeLayout(handle.buffer, handle.capacity, handle.maxWriters, handle.maxReaders)
    this.buffer = handle.buffer
    this.id = handle.id
    this.registry = handle.registry ? attachPipePublicationRegistry(handle.registry) : undefined
    this.capacity = handle.capacity
    this.maxWriters = handle.maxWriters
    this.maxReaders = handle.maxReaders
    this.wake = handle.wake
    this.control = new Int32ArrayConstructor(this.buffer, 0, 6)
    this.handoff = new Int32ArrayConstructor(this.buffer, 40, 1)
    const space = pipeSpace(this.buffer, this.capacity, this.maxWriters, this.maxReaders, () =>
      this.scavenge(),
    )
    const ringBytes = space.layout.ringBytes
    const writerSlots = { __proto__: null, length: this.maxWriters }
    const readerSlots = { __proto__: null, length: this.maxReaders }
    const wake = () => this.signal()
    this.writers = arrayFrom(
      writerSlots,
      (_, slot) => new Ring(space, HEADER + slot * ringBytes, slot, wake, this.registry),
    )
    this.sources = new PipeSources(this.buffer, this.writers, () => this.switchToRelay())
    this.readers = arrayFrom(
      readerSlots,
      (_, slot) =>
        new Ring(space, HEADER + (this.maxWriters + slot) * ringBytes, -1, wake, this.registry),
    )
  }
  /** An exhausted pool takes back pages earlier laps left behind, for example by a reader
   * stopped between its consuming CAS and its release, and wakes anyone waiting for one. */
  private scavenge(): boolean {
    let freed = false
    for (let index = 0; index < this.writers.length + this.readers.length; index++) {
      const ring =
        index < this.writers.length
          ? this.writers[index]!
          : this.readers[index - this.writers.length]!
      pipePause("scavenge.ring")
      if (ring.sweep(false)) freed = true
    }
    if (freed) this.signal()
    return freed
  }
  get relay(): boolean {
    return (atomicsLoad(this.control, PipeControl.MODE) & PipeMode.RELAY) !== 0
  }
  private get watched(): boolean {
    return (atomicsLoad(this.control, PipeControl.MODE) & PipeMode.WATCHED) !== 0
  }
  get disposed(): boolean {
    return atomicsLoad(this.control, PipeControl.DISPOSED) !== PipeFlag.CLEAR
  }
  /** What an epoll scan, which has no endpoint of its own, waits on. Read on every turn, so
   * disposing the pipe releases a scan whose supervisor died inside a move. */
  get live(): boolean {
    return !this.disposed
  }
  get closed(): boolean {
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      if (generation === PIPE_CLOSED_GENERATION) {
        // The retiring realm may have stopped before releasing every cell: finish for it.
        if (this.registry && !this.readers[this.readers.length - 1]!.retired) this.retireCells()
        return true
      }
      if (!this.disposed) return this.retireIdle(generation)
      // A disposed pipe admits nobody; retire it once, so its registry cells return.
      if (
        atomicsCompareExchange(
          this.control,
          PipeControl.GENERATION,
          generation,
          PIPE_CLOSED_GENERATION,
        ) !== generation
      )
        continue
      this.retireCells()
      return true
    }
  }
  /** Retire the pipe if no slot is alive. The one winning CAS releases its registry cells:
   * every endpoint is then dead, and an operation still running holds the cells it uses. */
  private retireIdle(generation: number): boolean {
    if (generation === 0) return false
    let alive = false
    for (let index = 0; index < this.writers.length + this.readers.length; index++) {
      const ring =
        index < this.writers.length
          ? this.writers[index]!
          : this.readers[index - this.writers.length]!
      const pid = ring.owner
      const reader = index >= this.writers.length
      if (
        reader
          ? this.readerPending(ring)
          : pid &&
            (pid === RECLAIMING || !this.registry?.isRevoked(mathAbs(pid))) &&
            (pid < 0 ? !ring.closed : ring.references > 0)
      ) {
        alive = true
        break
      }
    }
    if (alive) return false
    // A new reservation changes the generation AFTER publishing its negative owner but
    // BEFORE publishing references. A scan that passed that slot cannot retire the pipe.
    if (
      atomicsCompareExchange(
        this.control,
        PipeControl.GENERATION,
        generation,
        PIPE_CLOSED_GENERATION,
      ) !== generation
    )
      return false
    this.retireCells()
    return true
  }
  /** After a close: retire a registry-backed pipe now if that was its last live slot, so its
   * cells return even when no relay or broker is watching it. */
  settle(): boolean {
    return this.registry !== undefined && this.closed
  }
  /** Idempotent, so any realm may finish a retirement another realm began. It goes in ring
   * order, and the last reader's consumed cursor is the last one it retires. */
  private retireCells(): void {
    if (!this.registry) return
    ringForEach(this.writers, (ring) => ring.retire())
    ringForEach(this.readers, (ring) => ring.retire())
  }
  private admit(): void {
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      if (generation === PIPE_CLOSED_GENERATION || this.disposed)
        throw new Error("pipe endpoint is closed")
      const next = generation === -2 ? 1 : (generation + 1) | 0
      if (
        atomicsCompareExchange(this.control, PipeControl.GENERATION, generation, next) ===
        generation
      )
        return
    }
  }
  signal(): void {
    notify(this.wake)
  }
  private signalLifecycle(): void {
    atomicsAdd(this.control, PipeControl.READER_EPOCH, 1)
    this.signal()
  }
  readerAlive(ring: Ring): boolean {
    const pid = ring.owner
    return pid > 0 && ring.references > 0 && !this.registry?.isRevoked(pid)
  }
  /**
   * Who can still read this pipe, as one observation. A slot scanned empty can take a reader
   * before a later slot's closes, so a scan that finds no live reader counts only if no end
   * opened or closed during it. GENERATION moves before a new reader is live, so it alone keeps
   * the scan from reporting a pipe gone while one is. READER_EPOCH moves once a reader is live or
   * gone: without it a scan that saw the new reader still opening and the old one closed would
   * answer PENDING, though a reader was there all along. Each repeat needs another such change,
   * so the scan ends.
   */
  readerPresence(): PipeReaders {
    // Check the reader found alive last time before scanning every slot.
    if (this.readerAlive(this.readers[this.lastReader]!)) return PipeReaders.LIVE
    for (;;) {
      const epoch = atomicsLoad(this.control, PipeControl.READER_EPOCH)
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      const presence = this.scanReaders()
      if (presence === PipeReaders.LIVE) return presence
      if (
        atomicsLoad(this.control, PipeControl.GENERATION) === generation &&
        atomicsLoad(this.control, PipeControl.READER_EPOCH) === epoch
      )
        return presence
    }
  }
  private scanReaders(): PipeReaders {
    let presence: PipeReaders = PipeReaders.GONE
    for (let index = 0; index < this.readers.length; index++) {
      const ring = this.readers[index]!
      if (this.readerAlive(ring)) {
        this.lastReader = index
        return PipeReaders.LIVE
      }
      if (this.readerPending(ring)) presence = PipeReaders.PENDING
    }
    return presence
  }
  /**
   * Slot-independent, pipe-wide `epoll` readiness and keyed epochs (`inSeq = published bytes +
   * relay moves`, `outSeq = times the write end became writable`, `errHupSeq = pipe-wide
   * closed/hangup/gen bits`). After the last close a relay read can return EAGAIN while bytes wait
   * for their delivery, so both a delivery and the relay becoming empty are edges. So is a short read
   * that left bytes behind: see `fellShort`.
   */
  epollState(rights: bigint, fifo?: PipeEpollFifoOptions): PipeEpollReadiness {
    const hideHangup = fifo?.hideHangup === true
    const canRead = (rights & RIGHT_FD_READ) !== 0n
    const canWrite = (rights & RIGHT_FD_WRITE) !== 0n
    let mask = 0
    let inSeq = 0
    let outSeq = 0
    const disposed = this.disposed
    const attempts = low(atomicsLoad(this.sources.sequence, 0))
    const gen = atomicsLoad(this.control, PipeControl.GENERATION) & PIPE_CLOSED_GEN_MASK
    let bits = 0
    if (disposed) bits |= PipeClosedBit.DISPOSED
    const readers = this.readerPresence()
    if (readers === PipeReaders.GONE) bits |= PipeClosedBit.READER_HANGUP
    if (readers === PipeReaders.LIVE) bits |= PipeClosedBit.HAS_READERS

    if (!canRead && this.eof()) bits |= PipeClosedBit.EOF
    if (canRead) {
      // Before the count: a read that does not see the mark yet took its bytes before this scan
      // counts the ones it left.
      if (!this.watched) atomicsOr(this.control, PipeControl.MODE, PipeMode.WATCHED)
      const { nbytes, ended } = disposed ? DISPOSED_CONTENTS : this.contents(this)
      if (ended) bits |= PipeClosedBit.EOF
      if (ended && nbytes <= 0 && this.relay) bits |= PipeClosedBit.DRAINED
      const hangup = !hideHangup && (ended || nbytes < 0)
      const readable = nbytes > 0 || hangup
      mask |= pipePollState(rights & RIGHT_FD_READ, {
        readable,
        writable: false,
        hangup,
        nbytes: nbytes > 0 ? nbytes : 0,
      })
      // `contents` counted these writes. A delivery by the relay is news too: a read before it
      // returned EAGAIN.
      inSeq = (this.sources.published + atomicsLoad(this.handoff, 0)) | 0
    }

    if (canWrite) {
      const { anyFull, consumed } = this.writerEpollStats()
      const rawHangup = disposed || readers === PipeReaders.GONE
      const hangup = !hideHangup && rawHangup
      const writeMask = pipePollState(rights & RIGHT_FD_WRITE, {
        readable: false,
        writable: (readers === PipeReaders.LIVE || hangup) && !disposed && !anyFull,
        hangup,
        nbytes: 0,
      })
      mask |= canRead ? writeMask & PollEvent.POLLOUT : writeMask
      // Not `hangup`: whether a watch hides it must not look like a change of the pipe.
      outSeq = this.writableEdges(
        (readers === PipeReaders.LIVE || rawHangup) && !anyFull,
        attempts,
        consumed,
      )
    }

    const errHupSeq =
      ((gen << PIPE_CLOSED_GEN_SHIFT) | bits) ^ (hideHangup ? PipeClosedBit.HIDE_HANGUP : 0)
    return { mask, inSeq, outSeq, errHupSeq }
  }

  /** Whether a live writer's ring is full, and the sum of every ring's consumed cursor. A slot that
   * was ever owned keeps an owner, so one without has no bytes to count. */
  private writerEpollStats(): { readonly anyFull: boolean; readonly consumed: number } {
    let anyFull = false
    let consumed = 0
    for (let i = 0; i < this.readers.length; i++) {
      const ring = this.readers[i]!
      if (ring.owner !== RING_UNOWNED) consumed = (consumed + low(ring.load(1))) | 0
    }
    for (let i = 0; i < this.writers.length; i++) {
      const ring = this.writers[i]!
      const pid = ring.owner
      if (pid === RING_UNOWNED) continue
      consumed = (consumed + low(ring.load(1))) | 0
      const liveWriter =
        pid > 0 && ring.references > 0 && !ring.closed && !this.registry?.isRevoked(pid)
      if (liveWriter && !ring.writable) anyFull = true
    }
    return { anyFull, consumed }
  }

  /**
   * How many times a scan found the write end writable again. Linux wakes writers only when a read
   * makes room in a full pipe, so a read of a pipe with room is no new edge. A pipe that filled
   * and drained between two scans was never seen full: bytes written to and read from it since the
   * last edge stand for that. `attempts` and `consumed` were read before `writable`. The ticket
   * count will do for `attempts`: a write takes its ticket inside its section, and the pipe is not
   * writable until that ends.
   *
   * Another writer's page can also make room when it goes back to the pool, without a read. If no
   * scan saw the pipe full before that, the edge waits for the next read.
   */
  private writableEdges(writable: boolean, attempts: number, consumed: number): number {
    const edge = this.writeEdge
    if (!writable) {
      edge.due = true
      return edge.count
    }
    if (!edge.due && (attempts === edge.attempts || consumed === edge.consumed)) return edge.count
    edge.due = false
    edge.attempts = attempts
    edge.consumed = consumed
    edge.count = (edge.count + 1) | 0
    return edge.count
  }

  private readerPending(ring: Ring): boolean {
    const pid = ring.owner
    if (pid === RECLAIMING) return !ring.abandoned
    if (pid === 0 || this.registry?.isRevoked(mathAbs(pid))) return false
    return pid < 0 || ring.references > 0
  }
  /** Whether every writer has closed, as one observation. */
  eof(): boolean {
    // Remember only where to look. A slot may close or change hands between a read and a poll.
    if (this.lastWriter && openWriter(this.lastWriter)) return false
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      const writer = ringFind(this.writers, openWriter)
      if (writer) {
        this.lastWriter = writer
        return false
      }
      // A child can reserve or reopen an earlier, already-scanned slot before its parent closes a
      // later slot. Validate the admission epoch so those two observations cannot manufacture EOF
      // while a reserved writer is still alive. A repeat needs another admission, so this ends.
      if (atomicsLoad(this.control, PipeControl.GENERATION) === generation) return true
    }
  }
  queued(): number {
    return this.sources.queued()
  }
  /** Bytes in writer rings, staged by the relay and in delivery rings. Readers must validate
   * the handoff generation because only the supervisor knows when these bytes are moving. */
  relayTotal(): number {
    return (
      this.queued() +
      mathMax(0, atomicsLoad(this.control, PipeControl.STAGED)) +
      availableBytes(this.readers)
    )
  }
  /** A reader can see the last close before the supervisor stops delivery. Only once every
   * writer has closed does `reader` wait for a move to end, also in a nonblocking read, as
   * Linux's `pipe_read` takes the pipe mutex under O_NONBLOCK: the supervisor publishes bytes
   * before it uncounts them, so a reader that already took the last ones would otherwise get
   * AGAIN at end of file. */
  relayDrained(reader: { readonly live: boolean }): boolean {
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      if (!this.eof()) return false
      const nbytes = this.relayAvailable(reader)
      if (atomicsLoad(this.control, PipeControl.GENERATION) === generation) return nbytes === 0
    }
  }
  /**
   * The unread bytes and whether every writer has closed, as one observation; -1 bytes once
   * `reader` is dead. Writers are checked first, so a final write cannot follow the byte count.
   * A writer that opened since could have added bytes, and a pipe that began to relay could have
   * moved them, so either starts over.
   */
  contents(reader: { readonly live: boolean }): PipeContents {
    for (;;) {
      const relay = this.relay
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      const ended = this.eof()
      const nbytes = relay ? this.relayAvailable(reader) : this.queued()
      if (this.relay !== relay) continue
      if (!ended || atomicsLoad(this.control, PipeControl.GENERATION) === generation)
        return { nbytes, ended }
    }
  }
  /** `relayTotal` for `reader`, read as one snapshot. The generation word is odd while the
   * supervisor moves bytes between the places it sums, and changes with every move. A scan that
   * overlaps a move could count the moving bytes twice, or pair a ring's cursors from either
   * side of it, so the reader waits for the move to end and scans again. Moves are short and
   * synchronous, and the supervisor never waits on a reader inside one. A supervisor that dies
   * inside a move leaves the word odd, so the scan returns -1 once `reader` is dead, for
   * example after the host disposes the pipe (disposal notifies the word). */
  relayAvailable(reader: { readonly live: boolean }): number {
    for (;;) {
      const before = atomicsLoad(this.handoff, 0)
      if (before & 1) {
        if (!reader.live) return -1
        awaitHandoff(this.handoff, before)
        continue
      }
      const total = this.relayTotal()
      if (atomicsLoad(this.handoff, 0) === before) return total
      if (!reader.live) return -1
    }
  }
  /**
   * `reader` took fewer bytes than it asked for. On Linux that means the pipe was empty, and a program
   * with an `EPOLLET` watch may then wait for the next event (epoll(7), question 9). Here a read can
   * also stop at the end of a relay delivery, at a byte another thread took or at the size of one
   * kernel reply. So bytes it left behind count as having arrived after it: one more edge, as a
   * finished handoff is, with nothing moved. Only a read that took bytes gets here, so watches
   * cannot wake each other without progress.
   */
  fellShort(reader: { readonly live: boolean }): void {
    if (!this.watched) return
    // A relay that starts meanwhile may move bytes out of this sum, but each move is an edge too.
    const left = this.relay ? this.relayAvailable(reader) : this.queued()
    if (left > 0) atomicsAdd(this.handoff, 0, HANDOFF_STEP)
  }
  /** A stopped reader can leave the selection bit set before publishing relay mode.
   * The next direct read or supervisor pump can finish the same one-way switch. */
  relayReady(): boolean {
    if (this.relay) return true
    if (!this.sources.relaying) return false
    this.switchToRelay()
    return true
  }
  switchToRelay(): void {
    if (this.relay) return
    this.sources.startRelaying()
    // Revoke the old direct consumer's lease BEFORE publishing relay mode. A delayed direct
    // read cannot advance a ring's cursor after the supervisor takes over consumption.
    ringForEach(this.writers, (ring) => ring.freezeForRelay())
    atomicsOr(this.control, PipeControl.MODE, PipeMode.RELAY)
    this.signal()
  }
  /** A reference for `pid`'s end with its lifetime cell: a reservation bound at once. */
  retain(
    pid: number,
    mode: PipeDirection,
    fdflags?: SharedArrayBuffer,
    descriptionId?: string,
  ): PipeEndpoint {
    this.checkProcess(pid)
    // Allocate before acquiring a ring reference, so failed allocation owns no endpoint.
    const flags = fdflags ?? this.allocateShared(ENDPOINT_CELL_BYTES)
    const descId = fdflags === undefined ? cryptoRandomUUID() : descriptionId
    const lifetime = this.allocateShared(ENDPOINT_CELL_BYTES)
    return this.bind(this.reserve(pid, mode), lifetime, flags, descId)
  }
  private checkProcess(pid: number): void {
    if (!numberIsInteger(pid) || pid <= 0 || pid > 0x7fffffff || this.closed)
      throw new Error("invalid pipe process")
    if (
      this.registry?.isRevoked(pid) ||
      ringSome(this.writers, (ring) => ring.owner === pid && ring.references < 0) ||
      ringSome(this.readers, (ring) => ring.owner === pid && ring.references < 0)
    )
      throw new Error("pipe process is revoked")
  }
  /**
   * One more reference on `pid`'s ring for `mode`, with no lifetime cell yet. The token is
   * consumed exactly once, by `bind` or by `release`.
   */
  reserve(pid: number, mode: PipeDirection): PipeReservation {
    this.checkProcess(pid)
    enterPipeReservation(this.bootstrap)
    try {
      return this.reserveSlot(pid, mode)
    } finally {
      clearPipeReservation(this.bootstrap)
    }
  }
  /** The endpoint that owns `reservation`'s reference; its close releases the reference. */
  bind(
    reservation: PipeReservation,
    lifetime: SharedArrayBuffer | ArrayBuffer,
    fdflags: SharedArrayBuffer | ArrayBuffer,
    descriptionId?: string,
  ): PipeEndpoint {
    const { pid, mode, slot, incarnation } = this.checkedReservation(reservation)
    return new PipeEndpoint(this, pid, mode, slot, incarnation, lifetime, fdflags, descriptionId)
  }
  /** Drop an unbound reservation's reference. */
  release(reservation: PipeReservation): void {
    const { mode, slot, incarnation } = this.checkedReservation(reservation)
    this.releaseSlot(mode, slot, incarnation)
  }
  /**
   * Whether `pid` holds ring `slot` of `mode` at `incarnation`: a process-level hold of that
   * end, not any one open description of it.
   */
  holds(pid: number, mode: PipeDirection, slot: number, incarnation: number): boolean {
    const ring = (mode === PipeDirection.WRITE ? this.writers : this.readers)[slot]
    return (
      ring !== undefined &&
      !this.disposed &&
      ring.owner === pid &&
      ring.incarnation === incarnation &&
      ring.references > 0 &&
      !this.registry?.isRevoked(pid)
    )
  }
  private checkedReservation(reservation: PipeReservation): PipeReservation {
    const rings = reservation.mode === PipeDirection.WRITE ? this.writers : this.readers
    if (
      reservation.pipeId !== this.id ||
      (reservation.mode !== PipeDirection.READ && reservation.mode !== PipeDirection.WRITE) ||
      !numberIsInteger(reservation.slot) ||
      reservation.slot < 0 ||
      reservation.slot >= rings.length
    )
      throw new RangeError("invalid pipe reservation")
    return reservation
  }
  /** Release one reference on a ring, freezing the ring when it was the last. */
  releaseSlot(mode: PipeDirection, slot: number, incarnation: number): void {
    const ring = (mode === PipeDirection.WRITE ? this.writers : this.readers)[slot]!
    const section = ring.enter(incarnation, this.reservationOwner)
    if (section !== Section.NONE) {
      try {
        this.dropReference(ring, mode)
      } finally {
        ring.leave(section)
      }
    }
    this.settle()
    this.signalLifecycle()
  }
  private dropReference(ring: Ring, mode: PipeDirection): void {
    for (;;) {
      const refs = ring.references
      if (refs <= 0) return
      if (atomicsCompareExchange(ring.refs, 0, refs, refs - 1) !== refs) continue
      if (refs === 1) this.freezeRing(ring, mode)
      return
    }
  }
  private freezeRing(ring: Ring, mode: PipeDirection): void {
    ring.freezeWriter()
    if (mode !== PipeDirection.READ) return
    ring.freezeReader()
    if (!this.relay) ringForEach(this.writers, (source) => source.freezeReader())
  }
  private reserveSlot(pid: number, mode: PipeDirection): PipeReservation {
    const rings = mode === PipeDirection.WRITE ? this.writers : this.readers
    // Deterministic probing makes simultaneous reservation of the SAME pid contend on the
    // same slot. Negative owner is an unpublished reservation, never a live writer/reader.
    let selected = -1
    let incarnation = 0
    for (let probe = 0; probe < rings.length; probe++) {
      const slot = (pid + probe) % rings.length
      const ring = rings[slot]!
      const owner = ring.owner
      if (owner === -pid) throw new Error("pipe process reservation is in progress")
      const own = owner === pid ? this.claimOwn(ring, pid, mode) : undefined
      if (own !== undefined) {
        selected = slot
        incarnation = own
        break
      }
      if (owner !== 0 || !this.claimFresh(ring, pid, mode, slot)) continue
      selected = slot
      break
    }
    if (selected < 0) {
      for (let probe = 0; probe < rings.length; probe++) {
        const slot = (pid + probe) % rings.length
        const reclaimed = this.reclaim(rings[slot]!, pid, mode)
        if (reclaimed === undefined) continue
        selected = slot
        incarnation = reclaimed
        break
      }
    }
    if (selected < 0)
      throw new ProcessError(
        PipeErrno.NFILE,
        `pipe ${mode} process limit reached: ${rings.length} slots are ${mode === PipeDirection.READ ? "live, unread, busy" : "live, busy"} or incarnation-exhausted`,
      )
    return this.reserved(pid, mode, selected, incarnation)
  }
  /** The reservation for a slot `pid` now holds one more reference on. */
  private reserved(
    pid: number,
    mode: PipeDirection,
    slot: number,
    incarnation: number,
  ): PipeReservation {
    try {
      // Both sides publish identity before checking the other side. Concurrent first reader
      // and writer reservations cannot both miss registering the direct consumer's lease.
      // No producer can publish bytes until its reservation has returned the endpoint.
      if (mode === PipeDirection.WRITE && !this.relay) {
        const reader = ringFind(this.readers, (candidate) => this.readerAlive(candidate))
        if (reader) this.writers[slot]!.bind(reader.owner, RingBindKind.CONSUMED)
      }
      if (mode === PipeDirection.READ) this.bindReader(pid, this.readers[slot]!)
      this.signalLifecycle()
      return { pipeId: this.id, pid, mode, slot, incarnation }
    } catch (error) {
      this.releaseSlot(mode, slot, incarnation)
      throw error
    }
  }
  /**
   * One more reference on `holder`'s home slot for `mode`: a fresh claim, one more on a live
   * slot, or a reopen in place of a slot its last release froze. `undefined` once the pipe has
   * closed; `REOPEN_REFUSED` while a section or a closed reader's unrecovered bytes hold the
   * slot. Only the holder reserves on its pipe, so its home slot is the only one it uses.
   */
  reserveHolder(
    holder: number,
    mode: PipeDirection,
  ): PipeReservation | typeof REOPEN_REFUSED | undefined {
    if (this.closed) return undefined
    this.checkProcess(holder)
    enterPipeReservation(this.bootstrap)
    try {
      return this.reserveHome(holder, mode)
    } finally {
      clearPipeReservation(this.bootstrap)
    }
  }
  private reserveHome(
    holder: number,
    mode: PipeDirection,
  ): PipeReservation | typeof REOPEN_REFUSED | undefined {
    const rings = mode === PipeDirection.WRITE ? this.writers : this.readers
    const slot = holder % rings.length
    const ring = rings[slot]!
    const owner = ring.owner
    if (owner === RING_UNOWNED || (owner === holder && ring.references > 0))
      return this.reserveSlot(holder, mode)
    // Only the holder reserves on a FIFO's pipe, so another owner here is a kernel bug.
    if (owner !== holder)
      throw new ProcessError(PipeErrno.INVAL, "pipe holder slot belongs to another process")
    const incarnation = this.reopenFrozen(ring, holder, mode)
    if (typeof incarnation !== "number") return incarnation
    return this.reserved(holder, mode, slot, incarnation)
  }
  /** `reclaim` for the holder's own frozen slot: the same fencing, but a failure on a live pipe
   * leaves the slot frozen for the next open instead of revoking the holder. */
  private reopenFrozen(
    ring: Ring,
    holder: number,
    mode: PipeDirection,
  ): number | typeof REOPEN_REFUSED | undefined {
    const epoch = atomicsLoad(ring.epoch, 0)
    const incarnation = incarnationOf(low(epoch))
    if (incarnation === LAST_INCARNATION)
      throw new ProcessError(
        PipeErrno.NFILE,
        `pipe ${mode} holder slot reopened ${LAST_INCARNATION} times`,
      )
    if (activeSections(low(epoch), high(epoch)) || !ring.closed) return REOPEN_REFUSED
    if (
      mode === PipeDirection.READ &&
      (ring.available !== 0 || recordCounter(ring.load(1)) !== recordCounter(ring.load(0)))
    )
      return REOPEN_REFUSED
    const reservation = ring.beginReservation(this.reservationOwner, holder)
    if (reservation === undefined) return REOPEN_REFUSED
    try {
      return (
        this.reclaimReserved(ring, holder, incarnation, holder, mode, this.refreezeHolder) ??
        REOPEN_REFUSED
      )
    } catch (error) {
      // Retirement won: admission or the cursor's RETIRED check refused the reopen.
      if (this.closed) return undefined
      throw error
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  /** Whether `holder`'s home ring for `mode` has references: a reserved or live end. */
  holderPresent(holder: number, mode: PipeDirection): boolean {
    const rings = mode === PipeDirection.WRITE ? this.writers : this.readers
    const ring = rings[holder % rings.length]!
    return ring.owner === holder && ring.references > 0 && !this.registry?.isRevoked(holder)
  }
  /** Back to the state the holder's last release left: owner set, cursors stopped, and the
   * reference word untouched, so a revocation that raced the reopen stands. */
  private readonly refreezeHolder = (ring: Ring, holder: number, mode: PipeDirection): void => {
    ring.freezeWriter()
    if (mode === PipeDirection.READ) ring.freezeReader()
    atomicsStore(ring.pid, 0, holder)
    this.signalLifecycle()
  }
  private bindReader(pid: number, own: Ring): void {
    // Also when the other slot is `pid`'s: its last release there stopped the direct cursors.
    if (ringSome(this.readers, (ring) => ring !== own && ring.owner > 0)) this.switchToRelay()
    if (this.relay) return
    ringForEach(this.writers, (source) => {
      if (source.owner > 0) source.bind(pid, RingBindKind.CONSUMED)
    })
  }
  /**
   * `pid`'s own ring at its current incarnation, or at a new one when `pid`'s last release froze
   * the ring: the kernel holds a pipe end again each time a message carries it. `undefined` when
   * the ring cannot be claimed now, for example while the relay looks at it. `pid` then takes
   * another slot.
   */
  private claimOwn(ring: Ring, pid: number, mode: PipeDirection): number | undefined {
    const { incarnation, mode: section } = ring.enterCurrent(this.reservationOwner)
    try {
      if (ring.owner !== pid) return undefined
      if (this.addReference(ring)) return incarnation
    } finally {
      ring.leave(section)
    }
    return this.reclaim(ring, pid, mode, this.refreezeHolder)
  }
  /** One more reference on a live ring; `false` when its last one was released. */
  private addReference(ring: Ring): boolean {
    for (;;) {
      const refs = ring.references
      if (refs < 0) throw new Error("pipe process is revoked")
      if (refs === 0) return false
      if (atomicsCompareExchange(ring.refs, 0, refs, refs + 1) === refs) return true
    }
  }
  private claimFresh(ring: Ring, pid: number, mode: PipeDirection, slot: number): boolean {
    const reservation = ring.beginReservation(this.reservationOwner, pid)
    if (reservation === undefined) return false
    try {
      if (atomicsCompareExchange(ring.pid, 0, RING_UNOWNED, -pid) !== RING_UNOWNED) return false
      // Never clear a bit. A closed or reclaimed writer may still have committed records.
      if (mode === PipeDirection.WRITE) this.sources.admitWriter(slot)
      this.occupy(ring, pid, mode)
      return true
    } catch (error) {
      this.abandon(ring, pid, mode)
      throw error
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  private reclaim(
    ring: Ring,
    pid: number,
    mode: PipeDirection,
    failed = this.abandon,
  ): number | undefined {
    const owner = ring.owner
    const epoch = atomicsLoad(ring.epoch, 0)
    const incarnation = incarnationOf(low(epoch))
    if (owner <= 0 || activeSections(low(epoch), high(epoch)) || incarnation === LAST_INCARNATION)
      return undefined
    if (!ring.closed || (ring.references > 0 && !this.registry?.isRevoked(owner))) return undefined
    // Writers append after old committed records. The consumer keeps its cursor and pin;
    // counted sections exclude old producers even when committed bytes remain.
    if (
      mode === PipeDirection.READ &&
      (ring.available !== 0 || recordCounter(ring.load(1)) !== recordCounter(ring.load(0)))
    )
      return undefined
    const reservation = ring.beginReservation(this.reservationOwner, pid)
    if (reservation === undefined) return undefined
    try {
      return this.reclaimReserved(ring, owner, incarnation, pid, mode, failed)
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  /** Under the caller's reservation, which every change of a slot's incarnation takes first. */
  private advanceReserved(ring: Ring, owner: number, incarnation: number): boolean {
    // `owner` itself may have reopened the slot since the caller read it. The relay would stop the
    // cursors of that live ring if it saw `RECLAIMING` there.
    if (ring.incarnation !== incarnation) return false
    if (atomicsCompareExchange(ring.pid, 0, owner, RECLAIMING) !== owner) return false
    if (!ring.advance(incarnation)) {
      atomicsStore(ring.pid, 0, owner)
      this.signalLifecycle()
      return false
    }
    return true
  }
  private reclaimReserved(
    ring: Ring,
    owner: number,
    incarnation: number,
    pid: number,
    mode: PipeDirection,
    failed: (ring: Ring, pid: number, mode: PipeDirection) => void,
  ): number | undefined {
    if (!this.advanceReserved(ring, owner, incarnation)) return undefined
    try {
      pipePause("reclaim.advanced")
      // The advanced incarnation fences every earlier producer and the new one is not
      // admitted yet, so pages a stopped writer or reader left behind can all go now.
      ring.sweep(true)
      atomicsStore(ring.refs, 0, RingRefs.NONE)
      atomicsStore(ring.demand, 0, NO_DEMAND)
      ring.reopen(pid, RingBindKind.PUBLISHED)
      if (mode === PipeDirection.READ) ring.reopen(pid, RingBindKind.CONSUMED)
      atomicsStore(ring.pid, 0, -pid)
      if (mode === PipeDirection.READ) this.switchToRelay()
      this.occupy(ring, pid, mode)
      return incarnation + 1
    } catch (error) {
      failed(ring, pid, mode)
      throw error
    }
  }
  private occupy(ring: Ring, pid: number, mode: PipeDirection): void {
    this.admit()
    ring.bind(pid, RingBindKind.PUBLISHED)
    if (mode === PipeDirection.READ) ring.bind(pid, RingBindKind.CONSUMED)
    else if (!this.relay) {
      const reader = ringFind(this.readers, (candidate) => this.readerAlive(candidate))
      if (reader) ring.bind(reader.owner, RingBindKind.CONSUMED)
    }
    if (this.registry?.isRevoked(pid)) throw new Error("pipe process is revoked")
    if (atomicsCompareExchange(ring.refs, 0, RingRefs.NONE, RingRefs.FIRST) !== RingRefs.NONE)
      throw new Error("pipe process is revoked")
    atomicsStore(ring.pid, 0, pid)
  }
  private readonly abandon = (ring: Ring, pid: number, mode: PipeDirection): void => {
    ring.freezeWriter()
    if (mode === PipeDirection.READ) ring.freezeReader()
    atomicsStore(ring.refs, 0, RingRefs.FROZEN)
    atomicsStore(ring.pid, 0, pid)
    this.signalLifecycle()
  }
  private revokeRing(ring: Ring, pid: number, readers: boolean): void {
    const { mode: section } = ring.enterCurrent(this.reservationOwner)
    try {
      if (mathAbs(ring.owner) !== pid || ring.references < 0) return
      ring.freezeWriter()
      if (readers) {
        ring.freezeReader()
        if (!this.relay) ringForEach(this.writers, (source) => source.freezeReader())
      }
      atomicsExchange(ring.refs, 0, RingRefs.FROZEN)
    } finally {
      ring.leave(section)
    }
  }
  revoke(pid: number, mode?: PipeDirection): void {
    const revokeRings = (rings: readonly Ring[], readers: boolean): void => {
      ringForEach(rings, (ring) => this.revokeRing(ring, pid, readers))
    }
    if (mode === PipeDirection.READ) revokeRings(this.readers, true)
    else if (mode === PipeDirection.WRITE) revokeRings(this.writers, false)
    else {
      revokeRings(this.writers, false)
      revokeRings(this.readers, true)
    }
    this.signalLifecycle()
  }
  /** Physical exit can precede or follow PID revocation. A live sibling may still write. */
  acknowledgeWorkerStopped(deadImageId: number): boolean {
    if (!deadImageId) return false
    let cleared = false
    for (let index = 0; index < this.readers.length; index++) {
      const ring = this.readers[index]!
      // Only the relay can recover an unread delivery. Keep its incarnation and cursors.
      if (!ring.clearStoppedOwner(deadImageId, false)) continue
      cleared = true
      this.finishAbandonedRelease(ring, PipeDirection.READ, ring.incarnation)
    }
    for (let index = 0; index < this.writers.length; index++) {
      const ring = this.writers[index]!
      if (!ring.clearStoppedOwner(deadImageId, true)) continue
      cleared = true
      this.sweepPendingWriter(ring)
    }
    if (cleared) this.signal()
    return cleared
  }
  sweepPendingWriters(): void {
    for (let index = 0; index < this.writers.length; index++)
      this.sweepPendingWriter(this.writers[index]!)
  }
  private finishAbandonedRelease(ring: Ring, mode: PipeDirection, incarnation: number): void {
    const owner = ring.owner
    if (owner <= 0 || ring.references !== RingRefs.NONE || ring.closed) return
    const section = ring.enter(incarnation, this.reservationOwner)
    if (section === Section.NONE) return
    try {
      if (ring.owner === owner && ring.references === RingRefs.NONE && !ring.closed)
        this.freezeRing(ring, mode)
    } finally {
      ring.leave(section)
    }
  }
  private sweepPendingWriter(ring: Ring): void {
    const epoch = atomicsLoad(ring.epoch, 0)
    const lo = low(epoch)
    if (!(lo & EPOCH_NEEDS_SWEEP)) return
    const owner = ring.owner
    if (owner <= 0) return
    const incarnation = incarnationOf(lo)
    // Finish a last release even when another section still prevents the fenced sweep.
    this.finishAbandonedRelease(ring, PipeDirection.WRITE, incarnation)
    if (activeSections(lo, high(epoch)) || incarnation === LAST_INCARNATION) return
    if (!ring.closed || (ring.references > 0 && !this.registry?.isRevoked(owner))) return
    this.sweepAbandonedWriter(ring, owner, incarnation)
  }
  private sweepAbandonedWriter(ring: Ring, owner: number, incarnation: number): void {
    const reservation = ring.beginReservation(this.reservationOwner, owner, true)
    if (reservation === undefined) return
    try {
      // A reclaim may have won before the reservation. Never advance its replacement.
      const lo = low(atomicsLoad(ring.epoch, 0))
      if (!(lo & EPOCH_NEEDS_SWEEP) || ring.owner !== owner || incarnationOf(lo) !== incarnation)
        return
      if (!this.advanceReserved(ring, owner, incarnation)) return
      try {
        ring.sweep(true)
      } finally {
        atomicsStore(ring.pid, 0, owner)
      }
    } finally {
      ring.releaseReservation(reservation)
      this.signal()
    }
  }
  recoverReservations(owner: number): void {
    const writers = ringReduce(
      this.writers,
      0,
      (count, ring) => count + NumberConstructor(ring.recoverReservation(owner, false)),
    )
    const readers = ringReduce(
      this.readers,
      0,
      (count, ring) => count + NumberConstructor(ring.recoverReservation(owner, true)),
    )
    if (writers || readers) this.signalLifecycle()
  }
}

/** A reference to one reading/writing process's endpoint, usable directly or after cloning its
 * handle into a worker. Duplicated descriptors should share one OpenDescription as usual.
 */
export class PipeEndpoint implements Stream {
  readonly kind = "pipe" as const
  readonly endsWithSlot = true
  readonly notification: Int32Array
  /** The kernel allocates a pipe end's endpoint id when it installs the slot. */
  readonly kernelEndpoint: KernelEndpoint
  private readonly lifetime: Int32Array
  private readonly flags: Int32Array
  constructor(
    private readonly state: PipeState,
    readonly pid: number,
    readonly mode: PipeDirection,
    readonly slot: number,
    readonly incarnation: number,
    lifetime: SharedArrayBuffer | ArrayBuffer,
    fdflags: SharedArrayBuffer | ArrayBuffer,
    readonly descriptionId?: string,
  ) {
    this.notification = state.wake
    const endpoint = {
      slotKind: SlotKind.PIPE,
      endpointId: 0,
      secondary: mode === PipeDirection.WRITE,
    }
    this.kernelEndpoint = state.realmLocal
      ? endpoint
      : {
          ...endpoint,
          ring: {
            pipeId: state.id,
            pid,
            slot,
            incarnation,
            directoryWake: state.sharedDirectoryWake,
            ...(descriptionId !== undefined ? { descriptionId } : {}),
          },
          pipeFlags: { buffer: fdflags as SharedArrayBuffer, posted: undefined },
          hold: () => this.holdRing(),
        }
    this.lifetime = new Int32ArrayConstructor(lifetime)
    this.flags = new Int32ArrayConstructor(fdflags, 0, 1)
  }
  private get ring(): Ring {
    return (this.mode === PipeDirection.WRITE ? this.state.writers : this.state.readers)[this.slot]!
  }
  get live(): boolean {
    return (
      !this.state.disposed &&
      atomicsLoad(this.lifetime, 0) !== PipeLifetime.CLOSED &&
      this.ring.incarnation === this.incarnation &&
      this.ring.references > 0 &&
      !this.state.registry?.isRevoked(this.pid)
    )
  }
  get fdflags(): number {
    return atomicsLoad(this.flags, 0)
  }
  set fdflags(value: number) {
    atomicsStore(this.flags, 0, value)
  }
  handle(): PipeEndpointHandle {
    return {
      id: this.state.id,
      buffer: this.state.buffer,
      capacity: this.state.capacity,
      maxWriters: this.state.maxWriters,
      maxReaders: this.state.maxReaders,
      wake: this.notification,
      pid: this.pid,
      mode: this.mode,
      slot: this.slot,
      incarnation: this.incarnation,
      lifetime: typedArrayBuffer(this.lifetime) as SharedArrayBuffer,
      fdflags: typedArrayBuffer(this.flags) as SharedArrayBuffer,
      ...(this.descriptionId !== undefined ? { descriptionId: this.descriptionId } : {}),
      registry: this.state.registry?.handle(),
    }
  }
  forProcess(pid: number): PipeEndpoint {
    if (!this.live) throw new Error("pipe endpoint is closed")
    return pid === this.pid
      ? this
      : this.state.retain(
          pid,
          this.mode,
          typedArrayBuffer(this.flags) as SharedArrayBuffer,
          this.descriptionId,
        )
  }
  retainSuccessor(): PipeEndpoint {
    if (!this.live) throw new Error("pipe endpoint is closed")
    return this.state.retain(
      this.pid,
      this.mode,
      typedArrayBuffer(this.flags) as SharedArrayBuffer,
      this.descriptionId,
    )
  }
  inherit(pid: number): PipeEndpoint {
    return this.forProcess(pid)
  }
  revoke(): void {
    this.state.registry?.revoke(this.pid)
    this.state.revoke(this.pid, this.mode)
  }
  close(): void {
    this.release(PipeLifetime.OPEN)
  }
  /**
   * The kernel holds this end's ring for the process: the process's last slot of the end decides
   * when the reference goes, so `close` no longer releases it and the returned function does.
   */
  private holdRing(): () => void {
    // The page and Worker imported the same lifetime. Once the kernel owns it,
    // disposing the page proxy must not consume the successor's same-PID reference.
    atomicsCompareExchange(this.lifetime, 0, PipeLifetime.OPEN, PipeLifetime.KERNEL)
    return () => this.release(PipeLifetime.KERNEL)
  }
  private release(owner: typeof PipeLifetime.OPEN | typeof PipeLifetime.KERNEL): void {
    if (atomicsCompareExchange(this.lifetime, 0, owner, PipeLifetime.CLOSED) !== owner) return
    this.state.releaseSlot(this.mode, this.slot, this.incarnation)
  }
  tryWrite(chunks: readonly Uint8Array[]): number {
    return this.writeNow(chunks, WholeWrite.ATOMIC)
  }
  /** Every byte at once, or `undefined` when the write may go in parts. */
  writeWhole(chunks: readonly Uint8Array[]): number | undefined {
    const result = this.writeNow(chunks, WholeWrite.ALL)
    return result === -PipeErrno.AGAIN && !this.ring.atomic(length(chunks)) ? undefined : result
  }
  private writeNow(chunks: readonly Uint8Array[], wholes: WholeWrite): number {
    if (this.mode !== PipeDirection.WRITE || !this.live) return -PipeErrno.BADF
    if (!length(chunks)) return 0
    const readers = this.state.readerPresence()
    if (readers !== PipeReaders.LIVE)
      return readers === PipeReaders.GONE ? -PipeErrno.PIPE : -PipeErrno.AGAIN
    const result = this.ring.write(
      chunks,
      () => this.live,
      this.state.sources.sequence,
      this.incarnation,
      this.state.reservationOwner,
      wholes,
    )
    if (result > 0) this.state.signal()
    return result
  }
  /** `request` is what the program asked for, when `chunks` holds only the part one reply can carry. */
  tryRead(chunks: readonly Uint8Array[], request?: number): number {
    if (this.mode !== PipeDirection.READ || !this.live) return -PipeErrno.BADF
    const wanted = length(chunks)
    if (!wanted) return 0
    const asked = request ?? wanted
    if (this.state.relay) return this.readDelivery(chunks, asked)
    const taken = this.state.sources.take(chunks, wanted, false)
    if (taken > 0) {
      if (taken < asked) this.state.fellShort(this)
      this.state.signal()
      return taken
    }
    const ended = this.state.eof() && this.state.queued() === 0
    // Checked last: a relay that started meanwhile may hold the bytes the writer rings lack.
    if (this.state.relay) return this.readDelivery(chunks, asked)
    return ended ? 0 : -PipeErrno.AGAIN
  }

  private readDelivery(chunks: readonly Uint8Array[], asked: number): number {
    const section = this.ring.enter(this.incarnation, this.state.reservationOwner)
    if (section === Section.NONE) return -PipeErrno.BADF
    try {
      if (!this.live) return -PipeErrno.BADF
      const total = length(chunks)
      const wanted = mathMin(total, this.state.capacity)
      let result = this.ring.readWhole(chunks, total, wanted)
      const short = result === HELD_LESS && this.fallsShort(wanted)
      if (short) result = -PipeErrno.AGAIN
      else if (result === HELD_LESS) result = this.ring.read(chunks, false, undefined, 0, total)
      if (result > 0) {
        if (result < asked) this.state.fellShort(this)
        this.state.signal()
      }
      if (result === -PipeErrno.AGAIN) {
        if (this.state.relayDrained(this)) return 0
        if (this.ring.request(wanted, short)) this.state.signal()
      }
      return result
    } finally {
      this.ring.leave(section)
    }
  }
  /**
   * Whether every writer has closed and the pipe holds more for this read than its delivery does,
   * which the relay made before the last writes or for a smaller read. The read then asks for a
   * full delivery instead of returning fewer bytes than the pipe holds beside a hangup. The relay
   * makes that one after the last close, for at least this many bytes, so only another read of
   * this end can make it fall short again; `deliveredAll` marks the one exception.
   */
  private fallsShort(wanted: number): boolean {
    const held = this.ring.available
    if (held === 0 || held >= wanted || this.ring.deliveredAll(held)) return false
    return this.state.eof() && this.state.relayAvailable(this) > held
  }

  /**
   * Whether a FIFO goes on although a read returned 0. The relay stops a delivery at each last close
   * and restarts it on a later turn, so a read can meet that stop after a writer returned, and even
   * closed again. If so, this asks the relay for `count` bytes of what the writer left. Only a new ask
   * wakes the relay: the signal also wakes this reader, which would otherwise never get to wait.
   */
  resumesAfterEnd(count: number): boolean {
    if (!this.state.relay || this.state.relayDrained(this)) return false
    const section = this.ring.enter(this.incarnation, this.state.reservationOwner)
    if (section === Section.NONE) return true
    try {
      if (this.ring.request(count, false)) this.state.signal()
    } finally {
      this.ring.leave(section)
    }
    return true
  }

  read(chunks: readonly Uint8Array[], held?: HoldWhile): number {
    return blockOnPipe(this.notification, this.state, () => this.tryRead(chunks), held)
  }
  write(chunks: readonly Uint8Array[], held?: HoldWhile): number {
    return blockOnPipe(this.notification, this.state, () => this.tryWrite(chunks), held)
  }
  readiness(): Readiness {
    if (!this.live) return this.closedReadiness()
    if (this.mode === PipeDirection.WRITE) {
      const readers = this.state.readerPresence()
      const hangup = readers === PipeReaders.GONE
      const readiness = {
        readable: false,
        writable: readers !== PipeReaders.PENDING && this.ring.writable,
        hangup,
        nbytes: 0,
      }
      if (!hangup) return readiness
      // Guest-only stdio grants both directions. Preserve Preview 1's hangup while
      // reporting the lost reader as POLLERR on this write end, even when full.
      const poll = readiness.writable ? PollEvent.POLLOUT | PollEvent.POLLERR : PollEvent.POLLERR
      return { ...readiness, poll }
    }
    const { nbytes, ended } = this.state.contents(this)
    if (nbytes < 0) return this.closedReadiness()
    return { readable: nbytes > 0 || ended, writable: false, hangup: ended, nbytes }
  }
  private closedReadiness(): Readiness {
    return { readable: this.mode === PipeDirection.READ, writable: false, hangup: true, nbytes: 0 }
  }
  async waitReaderHangup(): Promise<void> {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0)
      if (!this.live || this.state.readerPresence() === PipeReaders.GONE) return
      await waitChanged(this.notification, observed)
    }
  }
  waitReadable(): Promise<void> {
    return this.wait("readable")
  }
  waitWritable(): Promise<void> {
    return this.wait("writable")
  }
  private async wait(key: "readable" | "writable"): Promise<void> {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0)
      const state = this.readiness()
      if (state[key] || state.hangup) {
        // An earlier EAGAIN may have asked the relay for bytes it still holds, has delivered to a
        // different reader, or delivered here in part. Yield an actual task before retrying;
        // resolved-promise polling must not starve the supervisor's bounded relay task.
        if (
          key === "readable" &&
          this.mode === PipeDirection.READ &&
          this.state.relay &&
          atomicsLoad(this.ring.demand, 0) > NO_DEMAND &&
          (state.nbytes ?? 0) > 0
        ) {
          await new Promise<void>((resolve) => scheduleTimeout(resolve, 0))
        }
        return
      }
      await waitChanged(this.notification, observed)
    }
  }
}

/** Supervisor control plane. Source and delivery rings are in a bounded shared directory, so
 * synchronous fd_read sees newly inherited writers without needing MessagePort dispatch.
 * Rings page their storage from one pool per pipe, so the defaults reserve about 266 KB per
 * pipe whatever the slot count; see pipeReservationBytes(). Atomic writes are at most
 * PIPE_BUF bytes (or capacity in tiny configured rings). Reuse advances a
 * finite incarnation only after all synchronous mutations of the old incarnation leave.
 */
export class PipeController {
  private readonly state: PipeState
  private stopped = false
  private ownsRelay = false
  private runningRelay = false
  private delivery?: PipeDelivery
  private readonly onClosed?: () => void
  private readonly relayYield?: () => Promise<void>
  private readonly reopenable: boolean
  private reportedClosed = false
  constructor(options: PipeOptions = {}, attached?: PipeEndpointHandle) {
    this.onClosed = options.onClosed
    this.reopenable = options.reopenable === true
    // Guest code creates option objects too; an inherited getter must never see one.
    this.relayYield = objectHasOwn(options, "relayYield") ? options.relayYield : undefined
    if (attached)
      this.state = new PipeState(
        attached,
        options.allocateShared,
        options.checkActive,
        options.sharedDirectoryWake === true,
        options.interrupted,
      )
    else {
      const capacity = options.capacity ?? 65536
      const maxWriters = options.maxWriters ?? 16,
        maxReaders = options.maxReaders ?? 16
      if (
        !numberIsInteger(capacity) ||
        capacity < 8 ||
        capacity > 1 << 24 ||
        (capacity & (capacity - 1)) !== 0
      )
        throw new RangeError("pipe capacity must be a power of two between 8 and 16777216")
      if (!validLimit(maxWriters) || !validLimit(maxReaders))
        throw new RangeError("invalid pipe process limit")
      const wake = options.registry?.wake ?? options.wake ?? defaultPipeWake(options.allocateShared)
      if (!isSharedArrayBuffer(typedArrayBuffer(wake)) || typedArrayLength(wake) !== 1)
        throw new TypeError("pipe wake must be one shared int32")
      const buffer = (options.allocateShared ?? allocatePipeBuffer)(
        pipeLayout(capacity, maxWriters, maxReaders).bytes,
      )
      stampPipeLayout(buffer)
      this.state = new PipeState(
        {
          id: cryptoRandomUUID(),
          buffer,
          capacity,
          maxWriters,
          maxReaders,
          wake,
          registry: options.registry?.handle(),
          bootstrapClaim: options.bootstrapClaim,
        },
        options.allocateShared,
        options.checkActive,
        options.sharedDirectoryWake === true,
        options.interrupted,
      )
    }
    this.state.realmLocal = options.realmLocal === true
    if (options.relay !== "manual") this.startRelay()
  }
  get closed(): boolean {
    return this.state.closed
  }
  get mode(): "direct" | "relay" {
    return this.state.relay ? "relay" : "direct"
  }
  get notification(): Int32Array {
    return this.state.wake
  }
  /** What every endpoint of this pipe shares, for a holder that serves the pipe's rings. */
  sharedHandle(): PipeSharedHandle {
    const registry = this.state.registry?.handle()
    return {
      id: this.state.id,
      buffer: this.state.buffer,
      capacity: this.state.capacity,
      maxWriters: this.state.maxWriters,
      maxReaders: this.state.maxReaders,
      wake: this.state.wake,
      ...(registry ? { registry } : {}),
    }
  }
  retain(pid: number, mode: PipeDirection): PipeEndpoint {
    return this.state.retain(pid, mode)
  }
  bind(
    reservation: PipeReservation,
    lifetime: SharedArrayBuffer,
    fdflags: SharedArrayBuffer,
    descriptionId?: string,
  ): PipeEndpoint {
    return this.state.bind(reservation, lifetime, fdflags, descriptionId)
  }
  release(reservation: PipeReservation): void {
    this.state.release(reservation)
  }
  duplicate(endpoint: PipeEndpoint): PipeEndpoint {
    if (endpoint.handle().id !== this.state.id) throw new Error("endpoint belongs to another pipe")
    if (!endpoint.live) throw new Error("pipe endpoint is closed")
    return this.state.retain(
      endpoint.pid,
      endpoint.mode,
      endpoint.handle().fdflags,
      endpoint.descriptionId,
    )
  }
  revoke(pid: number): void {
    this.state.registry?.revoke(pid)
    this.state.revoke(pid)
  }
  recoverReservations(owner: number): void {
    this.state.recoverReservations(owner)
  }
  acknowledgeWorkerStopped(deadImageId: number): boolean {
    return this.state.acknowledgeWorkerStopped(deadImageId)
  }
  /** Bounded supervisor batch. Only an actual empty read posts demand; readiness never
   * reserves bytes. One outstanding delivery keeps a source record's unread tail ahead of
   * later writes. Its canonical consumption cursor decides the guest/reclaimer CAS winner.
   */
  pumpRelay(): void {
    if (this.stopped || this.state.disposed) return
    // Registry revocation wakes the supervisor even while the pipe is still direct.
    this.state.sweepPendingWriters()
    if (!this.state.relayReady()) return
    this.claimRelay()
    this.delivery ??= new PipeDelivery(this.state, this.reopenable)
    this.delivery.pump()
  }
  private claimRelay(): void {
    if (this.ownsRelay) return
    if (
      atomicsCompareExchange(
        this.state.control,
        PipeControl.SUPERVISOR,
        PipeFlag.CLEAR,
        PipeFlag.SET,
      ) !== PipeFlag.CLEAR
    )
      throw new Error("pipe already has a relay supervisor")
    this.ownsRelay = true
  }
  startRelay(): void {
    if (this.runningRelay || this.stopped) return
    this.claimRelay()
    this.runningRelay = true
    void this.serviceRelay()
  }
  private async serviceRelay(): Promise<void> {
    const signal = this.state.wake
    while (!this.stopped && !this.closed) {
      const observed = atomicsLoad(signal, 0)
      this.pumpRelay()
      if (this.stopped || this.closed) break
      // Our own progress causes one extra pass, then the fixed-point pump emits no changes.
      // Registry revocation has no pipe address, so registry-backed relays use the service word.
      if (atomicsLoad(signal, 0) !== observed) {
        // A microtask-only loop starves kill/exit MessagePort tasks under continuous traffic.
        await (this.relayYield?.() ?? new Promise<void>((resolve) => scheduleTimeout(resolve, 0)))
        continue
      }
      await waitChanged(signal, observed)
    }
    this.reportClosed()
  }
  private reportClosed(): void {
    if (!this.closed || this.reportedClosed) return
    this.reportedClosed = true
    this.onClosed?.()
  }
  dispose(): void {
    if (this.stopped) return
    this.stopped = true
    this.delivery = undefined
    atomicsStore(this.state.control, PipeControl.STAGED, NO_STAGED)
    atomicsStore(this.state.control, PipeControl.DISPOSED, PipeFlag.SET)
    // A reader may be waiting out a handoff this pipe's supervisor never finishes.
    atomicsNotify(this.state.handoff, 0)
    const rings = this.state.writers.length + this.state.readers.length
    for (let index = 0; index < rings; index++) {
      const ring =
        index < this.state.writers.length
          ? this.state.writers[index]!
          : this.state.readers[index - this.state.writers.length]!
      const pid = ring.owner
      if (pid > 0) this.state.revoke(pid)
    }
    this.state.signal()
    this.reportClosed()
  }
}

export function attachPipeEndpoint(
  handle: PipeEndpointHandle,
  options: Pick<
    PipeOptions,
    "allocateShared" | "checkActive" | "interrupted" | "sharedDirectoryWake"
  > = {},
): PipeEndpoint {
  const state = new PipeState(
    handle,
    options.allocateShared,
    options.checkActive,
    options.sharedDirectoryWake === true,
    options.interrupted,
  )
  const limit = handle.mode === PipeDirection.WRITE ? state.maxWriters : state.maxReaders
  if (!numberIsInteger(handle.slot) || handle.slot < 0 || handle.slot >= limit)
    throw new RangeError("invalid pipe slot")
  if (
    !numberIsInteger(handle.incarnation) ||
    handle.incarnation < 0 ||
    handle.incarnation > LAST_INCARNATION
  )
    throw new RangeError("invalid pipe incarnation")
  return new PipeEndpoint(
    state,
    handle.pid,
    handle.mode,
    handle.slot,
    handle.incarnation,
    handle.lifetime,
    handle.fdflags,
    handle.descriptionId,
  )
}
export function attachPipeController(
  handle: PipeEndpointHandle,
  options: Pick<PipeOptions, "relay" | "onClosed" | "allocateShared" | "relayYield"> = {},
): PipeController {
  return new PipeController(options, handle)
}

export interface PipeEpollFifoOptions {
  readonly hideHangup: boolean
}

export interface PipeEpollReadiness {
  readonly mask: number
  readonly inSeq: number
  readonly outSeq: number
  readonly errHupSeq: number
}
