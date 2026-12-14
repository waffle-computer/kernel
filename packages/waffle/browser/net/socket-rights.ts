import {
  EIO,
  EBADF,
  EAGAIN,
  ECANCELED,
  EINVAL,
  ENOBUFS,
  ENOTSUP,
  EPIPE,
} from "../../core/control/errno.js"
import type {
  InstalledSocketFd,
  ProcessContextRef,
  ReceivedTransfer,
  RetainTransfer,
  SocketTransferBridge,
} from "../../vfs/worker/protocol.js"
import type { KernelSocketEndpoint, SendResult } from "./endpoints.js"
import { SocketCallResult } from "./net-constants.js"
import {
  NET_FD_INCARNATION,
  NET_FD_WORDS,
  NET_WORD_FDS,
  NET_SCM_MAX_FD,
  NET_MSG_CMSG_CLOEXEC,
  NET_MSG_CTRUNC,
  NET_WORD_ARG3,
  NET_WORD_ARG1,
  NET_WORD_OP,
  NetOp,
  NET_RECV_STOP,
} from "./socket-lane-layout.js"
import { doneReply, mapFsError, restartReply, type ReplySpec } from "./socket-router-helpers.js"
import {
  contextRef,
  isOpCancelled,
  type AttachedLane,
  type ActiveOpControl,
} from "./socket-router-lane.js"

const PROCESS_LIMIT = 1024
const RUNTIME_LIMIT = 4096
const HOST_OWNER = Symbol("local service")
type Owner = number | typeof HOST_OWNER
type Source = RetainTransfer["source"]

interface Batch {
  readonly token: string
  readonly count: number
  release(): Promise<void>
}

export function requestSlots(words: Int32Array): InstalledSocketFd[] | undefined {
  const count = Atomics.load(words, NET_WORD_ARG3)
  if (count < 0 || count > NET_SCM_MAX_FD) return undefined
  return Array.from({ length: count }, (_, i) => {
    const base = NET_WORD_FDS + i * NET_FD_WORDS
    return {
      fd: Atomics.load(words, base),
      slotIncarnation: Atomics.load(words, base + NET_FD_INCARNATION) >>> 0,
    }
  })
}

/** The page charges pending retains, queued messages and pending releases together. */
export class TransferLedger {
  private readonly charged = new Map<Owner, number>()
  private readonly live = new Set<Batch>()
  private total = 0
  private readonly senders = new WeakMap<ProcessContextRef, number>()
  constructor(readonly fs: SocketTransferBridge) {}

  /** Thread lanes and successive exec images share one task quota. Standalone
   * filesystem contexts without a task each get a distinct negative key. */
  async sender(context: ProcessContextRef, ref: ProcessContextRef) {
    const known = this.senders.get(context)
    if (known !== undefined) return known
    const { pid } = await this.fs.socketCredentials(ref)
    const key = pid || -ref.contextKey
    this.senders.set(context, key)
    return key
  }

  private async retain(source: Source, owner: Owner): Promise<Batch | number> {
    const count = "slots" in source ? source.slots.length : source.handles.length
    if (count > NET_SCM_MAX_FD) return EINVAL
    const used = this.charged.get(owner) ?? 0
    if (this.total + count > RUNTIME_LIMIT || used + count > PROCESS_LIMIT) return ENOBUFS
    this.total += count
    this.charged.set(owner, used + count)
    const token = crypto.randomUUID()
    let release: Promise<void> | undefined
    const batch: Batch = { token, count, release: () => (release ??= this.release(batch, owner)) }
    this.live.add(batch)
    try {
      await this.fs.retainTransferFds({ token, source })
      return batch
    } catch (error) {
      await batch.release()
      return mapFsError(error)
    }
  }

  private async release(batch: Batch, owner: Owner) {
    try {
      await this.fs.releaseTransferFds(batch.token)
    } catch {
      // Best-effort cleanup: a faulted fs transport must not leak quota or wedge drain().
    } finally {
      this.untrack(batch, owner)
    }
  }

  private untrack(batch: Batch, owner: Owner) {
    if (!this.live.delete(batch)) return
    this.total -= batch.count
    const left = (this.charged.get(owner) ?? 0) - batch.count
    if (left > 0) {
      this.charged.set(owner, left)
      return
    }
    this.charged.delete(owner)
  }

  async drain() {
    await Promise.all(Array.from(this.live, (batch) => batch.release()))
  }

  async send(
    ep: KernelSocketEndpoint,
    data: Uint8Array,
    source: Source,
    abort: () => number,
    owner: Owner = HOST_OWNER,
  ): Promise<SendResult> {
    const peer = ep.unixPeer
    if (!peer) return { kind: SocketCallResult.Error, errno: ep.sendsShut() ? EPIPE : ENOTSUP }
    const batch = await this.retain(source, owner)
    if (typeof batch === "number") return { kind: SocketCallResult.Error, errno: batch }
    let queued = false
    try {
      const errno = abort()
      if (errno) return { kind: SocketCallResult.Error, errno }
      if (peer.shutRd || peer.fdsClosed || ep.unixPeer !== peer)
        return { kind: SocketCallResult.Error, errno: EPIPE }
      const offset = peer.recvTailOffset
      const result = ep.writeBytes(data)
      if (result.kind === SocketCallResult.Sent && result.count > 0) {
        peer.rights ??= new IncomingRights(this.fs)
        peer.rights.enqueue(offset, result.count, batch)
        queued = true
      }
      return result
    } finally {
      if (!queued) await batch.release()
    }
  }
}

interface Position {
  readonly offset: number
  readonly end: number
  readonly batch: Batch
}
const empty: ReceivedTransfer = { handles: [], slots: [] }

/** Only the first byte of each send owns rights. A short read takes the entire batch. */
export class IncomingRights {
  private readonly positions: Position[] = []
  reserved = false
  constructor(private readonly fs: SocketTransferBridge) {}

  enqueue(offset: number, length: number, batch: Batch) {
    this.positions.push({ offset, end: offset + length, batch })
  }

  prefix(head: number) {
    return (this.positions[0]?.offset ?? Infinity) - head
  }

  get pending() {
    return this.positions.length > 0
  }

  clear() {
    for (const { batch } of this.positions) void batch.release().catch(() => {})
    this.positions.length = 0
  }

  async receive(
    ep: KernelSocketEndpoint,
    cap: number,
    peek: boolean,
    capacity: number,
    cloexec: boolean,
    context?: ProcessContextRef,
    control?: ActiveOpControl,
  ) {
    const first = this.positions[0]!
    const head = ep.recvHeadOffset
    const atHead = first.offset === head
    const length = Math.min(cap, (atHead ? first.end : first.offset) - head)
    const read = () => (peek ? ep.peekBytes(length) : ep.consumeBytes(length))
    if (!atHead) return { data: read(), result: empty, truncated: false }
    this.reserved = true
    try {
      const result = capacity
        ? await this.install(first.batch, capacity, cloexec, context, control)
        : empty
      const data = read()
      if (!peek) {
        this.positions.shift()
        void first.batch.release().catch(() => {})
      }
      return {
        data,
        result,
        truncated: result.handles.length + result.slots.length < first.batch.count,
      }
    } finally {
      if (control) control.onCancel = undefined
      this.reserved = false
      ep.finishReservation()
    }
  }

  private async install(
    batch: Batch,
    capacity: number,
    cloexec: boolean,
    context?: ProcessContextRef,
    control?: ActiveOpControl,
  ) {
    const transaction = crypto.randomUUID()
    const request = { token: batch.token, transaction, capacity, cloexec, context }
    if (control)
      control.onCancel = () =>
        void this.fs.cancelReceivedFds({ token: batch.token, transaction }).catch(() => {})
    try {
      return await this.fs.installReceivedFds(request)
    } catch (error) {
      // A transport failure can hide a commit. Replay only this decision, never the read.
      if (error instanceof Error && "errno" in error && mapFsError(error) !== EIO) throw error
      return this.fs.installReceivedFds(request)
    }
  }
}

export function sendAbort(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  deadline: number,
) {
  if (ep.fdsClosed) return EBADF
  if (isOpCancelled(lane, control)) return ECANCELED
  if (deadline && performance.now() >= deadline) return EAGAIN
  return 0
}

export async function receiveRights(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  cap: number,
  peek: boolean,
  timed: boolean,
): Promise<ReplySpec> {
  const message = Atomics.load(lane.words, NET_WORD_OP) === NetOp.RECVMSG
  const capacity = message ? Atomics.load(lane.words, NET_WORD_ARG3) : 0
  const cloexec = (Atomics.load(lane.words, NET_WORD_ARG1) & NET_MSG_CMSG_CLOEXEC) !== 0
  if (capacity < 0 || capacity > NET_SCM_MAX_FD) return doneReply(EINVAL)
  if (isOpCancelled(lane, control)) return restartReply(timed)
  try {
    const { data, result, truncated } = await ep.rights!.receive(
      ep,
      cap,
      peek,
      capacity,
      cloexec,
      contextRef(lane),
      control,
    )
    const mode = peek ? data.length : NET_RECV_STOP
    return {
      ...doneReply(0, data.length, mode, 0, message && truncated ? NET_MSG_CTRUNC : 0, data),
      slots: result.slots,
    }
  } catch (error) {
    if (isOpCancelled(lane, control)) return restartReply(timed)
    return doneReply(mapFsError(error))
  }
}
