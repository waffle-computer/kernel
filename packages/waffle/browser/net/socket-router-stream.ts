// Byte transfer on sockets: `send`/`sendto` and `recv`/`recvfrom` with timeouts, `MSG_WAITALL`
// and `MSG_PEEK` on streams (datagrams hand off to their own module), and the peek
// continuation that pages a large peek out one lane frame at a time.
import {
  EAGAIN,
  EBADF,
  ECANCELED,
  EINVAL,
  EISCONN,
  ENOTCONN,
  ENOTSUP,
  EPIPE,
} from "../../core/control/errno.js"
import { requestSlots, receiveRights, sendAbort, type TransferLedger } from "./socket-rights.js"
import { SlotAccess } from "../../vfs/kernel/slot-table.js"
import { SOCKET_RECEIVE_WINDOW, type KernelSocketEndpoint } from "./endpoints.js"
import { EndpointWake, SocketCallResult, SocketState } from "./net-constants.js"
import {
  NET_DOMAIN_UNIX,
  NET_WORD_OP,
  NetOp,
  NET_MSG_CMSG_CLOEXEC,
  NET_LANE_PAYLOAD_BYTES,
  NET_MSG_DATAGRAM_MASK,
  NET_MSG_DONTWAIT,
  NET_MSG_KNOWN_MASK,
  NET_MSG_PEEK,
  NET_MSG_WAITALL,
  NET_RECV_STOP,
  NET_REPLY_DONE,
  NET_SEND_FLAG_NONBLOCK,
} from "./socket-lane-layout.js"
import { receiveDatagram, sendDatagram, type LaneReply } from "./socket-router-datagram.js"
import {
  doneReply,
  isEndpointTerminal,
  recvContinueMode,
  recvTerminalReply,
  resolveCallDeadline,
  restartReply,
  timeoutMsOf,
  type ReplySpec,
} from "./socket-router-helpers.js"
import type { ClaimedSocket } from "./socket-claim.js"
import {
  contextRef,
  isOpCancelled,
  takeHeldSend,
  waitForProgress,
  withClaim,
  type ActiveOpControl,
  type AttachedLane,
  type SocketOpServices,
} from "./socket-router-lane.js"

const NO_SLOTS: NonNullable<ReturnType<typeof requestSlots>> = []

interface WaitAllTracker {
  record(): void
  eligible(): number
  stop(): void
}

/**
 * One frame of a send. `total` counts the bytes from this frame's first to the caller's last, and
 * `to` is the SENDTO destination's wire address.
 */
export async function opSend(
  services: SocketOpServices,
  lane: AttachedLane,
  control: ActiveOpControl,
  flags: number,
  callId: number,
  total: number,
  payload: Uint8Array,
  to: Uint8Array | undefined,
): Promise<ReplySpec> {
  const slots =
    Atomics.load(lane.words, NET_WORD_OP) === NetOp.SENDMSG ? requestSlots(lane.words) : NO_SLOTS
  const held = takeHeldSend(lane, callId)
  if (!slots || (flags & ~NET_MSG_KNOWN_MASK) !== 0) {
    held?.release()
    return doneReply(slots ? ENOTSUP : EINVAL)
  }
  const send = async (claimed: ClaimedSocket): Promise<ReplySpec> => {
    const ep = claimed.endpoint
    const nonBlock = claimed.snapshot.nonBlock || (flags & NET_MSG_DONTWAIT) !== 0
    if (slots.length && ep.domain !== NET_DOMAIN_UNIX) return doneReply(ENOTSUP)
    if (slots.length && !payload.length) return doneReply(EINVAL)
    // TCP ignores a destination; a Unix stream socket refuses one.
    if (to && ep.domain === NET_DOMAIN_UNIX)
      return doneReply(ep.state === SocketState.Connected ? EISCONN : ENOTSUP)
    const baseTimeo = nonBlock ? 0 : timeoutMsOf(ep.sndTimeoSec, ep.sndTimeoUsec)
    const resolved = resolveCallDeadline(lane.sendCallDeadline, callId, baseTimeo)
    lane.sendCallDeadline = resolved.next
    const timed = !nonBlock && resolved.timed
    if (timed && resolved.expired) return doneReply(EAGAIN)
    if (ep.datagram) {
      return await sendDatagram(ep, ep.datagram, payload, total, to, lane.activeContext.egress, {
        nonBlock,
        timedOut: () => timed && performance.now() >= resolved.deadline,
        interrupted: () => parkedOpGuard(lane, control, ep, timed),
        wait: () => waitForProgress(lane, control, ep, timed, resolved.deadline),
      })
    }
    const frame: SendFrame = {
      lane,
      control,
      claimed,
      more: total > payload.byteLength,
      ep,
      nonBlock,
      timed,
      deadline: resolved.deadline,
      ledger: services.rights,
    }
    const reply = await sendFrame(frame, payload, slots, held !== undefined)
    if (frame.more && reply.val0 === payload.byteLength) lane.heldSend = { callId, claimed }
    return reply
  }
  return withClaim(services, lane, SlotAccess.WRITE, send, held)
}

interface SendFrame {
  readonly lane: AttachedLane
  readonly control: ActiveOpControl
  readonly claimed: ClaimedSocket
  /** The send has another frame after this one. */
  readonly more: boolean
  readonly ep: KernelSocketEndpoint
  readonly nonBlock: boolean
  readonly timed: boolean
  readonly deadline: number
  readonly ledger: TransferLedger
}

/**
 * Send a frame. A blocking send waits for room until every byte is in, as Linux's
 * unix_stream_sendmsg and tcp_sendmsg do. A signal, a timeout or an error after some bytes ends it
 * with their count.
 */
async function sendFrame(
  frame: SendFrame,
  payload: Uint8Array,
  slots: NonNullable<ReturnType<typeof requestSlots>>,
  resumed: boolean,
): Promise<ReplySpec> {
  let sent = 0
  for (;;) {
    const rest = sent ? payload.subarray(sent) : payload
    // The first bytes carry the descriptors.
    const reply = await sendPart(frame, rest, sent ? NO_SLOTS : slots, resumed || sent > 0)
    if (reply.kind !== NET_REPLY_DONE || reply.errno !== 0) return sent ? doneReply(0, sent) : reply
    sent += reply.val0 ?? 0
    if (frame.nonBlock) return doneReply(0, sent, NET_SEND_FLAG_NONBLOCK)
    if (frame.more || sent < payload.byteLength) frame.claimed.holdForSend()
    if (sent >= payload.byteLength) return doneReply(0, sent)
  }
}

/** Wait for room and send what fits of `payload`. `moved`: the call already sent some bytes. */
async function sendPart(
  { lane, control, ep, nonBlock, timed, deadline, ledger }: SendFrame,
  payload: Uint8Array,
  slots: NonNullable<ReturnType<typeof requestSlots>>,
  moved: boolean,
): Promise<ReplySpec> {
  const owner = slots.length ? await ledger.sender(lane.activeContext, contextRef(lane)) : undefined
  for (;;) {
    if (ep.fdsClosed) return doneReply(EBADF)
    if (lane.detached) return doneReply(ECANCELED)
    if (isOpCancelled(lane, control)) return restartReply(timed)
    if (timed && performance.now() >= deadline) return doneReply(EAGAIN)
    // A call that sent some bytes returns their count, and the next call gets the error.
    const pendingErr = moved ? ep.peekSendError() : ep.takeSendError()
    if (pendingErr !== 0) return doneReply(pendingErr)
    if (ep.state === SocketState.Connecting) {
      if (nonBlock) return doneReply(EAGAIN)
      const waitRes = await waitForProgress(lane, control, ep, timed, deadline)
      if (waitRes !== EndpointWake.Changed) return waitRes
      continue
    }
    // Linux's tcp_sendmsg fails a socket it never connected with EPIPE (sk_stream_wait_connect),
    // which signals; unix_stream_sendmsg reports ENOTCONN.
    if (ep.state !== SocketState.Connected)
      return doneReply(ep.domain === NET_DOMAIN_UNIX ? ENOTCONN : EPIPE)
    // An empty send still fails once sends are shut, as Linux checks before it looks at the size.
    if (payload.byteLength === 0) return doneReply(ep.sendsShut() ? EPIPE : 0, 0)
    const res = slots.length
      ? await ledger.send(
          ep,
          payload,
          { context: contextRef(lane), slots },
          () => sendAbort(lane, control, ep, timed ? deadline : 0),
          owner,
        )
      : ep.writeBytes(payload)
    if (res.kind === SocketCallResult.Error && res.errno === ECANCELED && !lane.detached)
      return restartReply(timed)
    if (res.kind === SocketCallResult.Sent) return doneReply(0, res.count)
    if (res.kind === SocketCallResult.Error) return doneReply(res.errno)
    if (nonBlock) return doneReply(EAGAIN)
    if (slots.length && ep.readiness().writable) continue
    const waitRes = await waitForProgress(lane, control, ep, timed, deadline)
    if (waitRes !== EndpointWake.Changed) return waitRes
  }
}

export async function opRecv(
  services: SocketOpServices,
  lane: AttachedLane,
  control: ActiveOpControl,
  requestedLen: number,
  flags: number,
  callId: number,
): Promise<LaneReply> {
  lane.peekState = undefined
  if (Atomics.load(lane.words, NET_WORD_OP) === NetOp.RECVMSG) flags &= ~NET_MSG_CMSG_CLOEXEC
  if ((flags & ~NET_MSG_DATAGRAM_MASK) !== 0) return doneReply(ENOTSUP)
  if (requestedLen < 0) return doneReply(EINVAL)
  return withClaim(services, lane, SlotAccess.READ, async (claimed) => {
    const ep = claimed.endpoint
    if (!ep.datagram && (flags & ~NET_MSG_KNOWN_MASK) !== 0) return doneReply(ENOTSUP)
    const isPeek = (flags & NET_MSG_PEEK) !== 0
    const nonBlock = claimed.snapshot.nonBlock || (flags & NET_MSG_DONTWAIT) !== 0
    const waitAll = !nonBlock && (flags & NET_MSG_WAITALL) !== 0
    const streamProbe = requestedLen === 0 && !ep.datagram
    const baseTimeo = nonBlock || streamProbe ? 0 : timeoutMsOf(ep.rcvTimeoSec, ep.rcvTimeoUsec)
    const resolved = resolveCallDeadline(lane.recvCallDeadline, callId, baseTimeo)
    lane.recvCallDeadline = resolved.next
    const timed = !nonBlock && resolved.timed
    if (timed && resolved.expired) return doneReply(EAGAIN)
    if (ep.datagram) {
      return await receiveDatagram(ep, ep.datagram, requestedLen, flags, {
        nonBlock,
        timedOut: () => timed && performance.now() >= resolved.deadline,
        interrupted: () => parkedOpGuard(lane, control, ep, timed),
        wait: () => waitForProgress(lane, control, ep, timed, resolved.deadline),
      })
    }
    const reply = await recvLoop(
      lane,
      control,
      ep,
      requestedLen,
      isPeek,
      nonBlock,
      waitAll,
      timed,
      resolved.deadline,
    )
    if (resolved.next && reply.val0) resolved.next.moved = true
    return reply
  })
}

async function recvLoop(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  requestedLen: number,
  isPeek: boolean,
  nonBlock: boolean,
  waitAll: boolean,
  timed: boolean,
  deadline: number,
): Promise<ReplySpec> {
  // Zero-length stream recv validates connected state & sticky SO_ERROR immediately without blocking (§4.7).
  if (requestedLen === 0) {
    if (ep.fdsClosed) return doneReply(EBADF)
    if (lane.detached) return doneReply(ECANCELED)
    const pendingErr = ep.takeSoError()
    if (pendingErr !== 0) return doneReply(pendingErr)
    if (ep.state !== SocketState.Connected && !ep.connectFailed) return doneReply(ENOTCONN)
    return doneReply(0, 0, NET_RECV_STOP)
  }
  while (ep.state === SocketState.Connecting) {
    if (ep.fdsClosed) return doneReply(EBADF)
    if (lane.detached) return doneReply(ECANCELED)
    if (isOpCancelled(lane, control)) return restartReply(timed)
    if (nonBlock) return doneReply(EAGAIN)
    const waitRes = await waitForProgress(lane, control, ep, timed, deadline)
    if (waitRes !== EndpointWake.Changed) return waitRes
  }
  if (ep.fdsClosed) return doneReply(EBADF)
  if (lane.detached) return doneReply(ECANCELED)
  if (isOpCancelled(lane, control)) return restartReply(timed)
  if (ep.state !== SocketState.Connected) {
    // A failed connect shut both directions: its error, then end of file, as tcp_recvmsg reads a
    // socket whose SYN drew a reset.
    const pendingErr = ep.takeSoError()
    if (pendingErr !== 0) return doneReply(pendingErr)
    if (!ep.connectFailed) return doneReply(ENOTCONN)
    return doneReply(0, 0, isPeek ? 0 : NET_RECV_STOP)
  }
  if (isPeek) {
    return recvPeek(lane, control, ep, requestedLen, nonBlock, waitAll, timed, deadline)
  }
  return recvConsume(lane, control, ep, requestedLen, nonBlock, waitAll, timed, deadline)
}

function createWaitAllTracker(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  cap: number,
  waitAll: boolean,
  timed: boolean,
  deadline: number,
): WaitAllTracker {
  if (!waitAll) return { record: () => {}, eligible: () => 0, stop: () => {} }
  let observedEndOffset = 0
  const record = () => {
    if (ep.queuedBytes > 0) {
      observedEndOffset = Math.max(
        observedEndOffset,
        Math.min(ep.recvHeadOffset + cap, ep.recvTailOffset),
      )
    }
  }
  const stop = ep.onStateChange(() => {
    if (lane.detached || ep.fdsClosed) return
    if (isOpCancelled(lane, control)) return
    if (timed && performance.now() >= deadline) return
    record()
  })
  return {
    record,
    eligible: () => Math.max(0, Math.min(cap, observedEndOffset - ep.recvHeadOffset)),
    stop,
  }
}

async function recvPeek(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  requestedLen: number,
  nonBlock: boolean,
  waitAll: boolean,
  timed: boolean,
  deadline: number,
): Promise<ReplySpec> {
  const cap = Math.min(requestedLen, SOCKET_RECEIVE_WINDOW)
  const tracker = createWaitAllTracker(lane, control, ep, cap, waitAll, timed, deadline)
  try {
    return await runRecvLoop(
      lane,
      control,
      ep,
      cap,
      nonBlock,
      waitAll,
      timed,
      deadline,
      0,
      tracker,
      (maxLen) => commitPeekSnapshot(lane, ep, maxLen),
    )
  } finally {
    tracker.stop()
  }
}

function commitPeekSnapshot(
  lane: AttachedLane,
  ep: KernelSocketEndpoint,
  maxLen: number,
): ReplySpec {
  const snap = ep.peekBytes(maxLen)
  const firstLen = Math.min(snap.byteLength, NET_LANE_PAYLOAD_BYTES)
  if (snap.byteLength > firstLen) {
    lane.peekState = { bytes: snap, offset: firstLen, endpointId: ep.id }
  }
  return doneReply(0, snap.byteLength, firstLen, 0, 0, snap.subarray(0, firstLen))
}

async function recvConsume(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  requestedLen: number,
  nonBlock: boolean,
  waitAll: boolean,
  timed: boolean,
  deadline: number,
): Promise<ReplySpec> {
  const frameCap = Math.min(requestedLen, NET_LANE_PAYLOAD_BYTES)
  const tracker = createWaitAllTracker(lane, control, ep, frameCap, waitAll, timed, deadline)
  try {
    return await runRecvLoop(
      lane,
      control,
      ep,
      frameCap,
      nonBlock,
      waitAll,
      timed,
      deadline,
      NET_RECV_STOP,
      tracker,
      (maxLen, forceStop, terminal) => {
        const data = ep.consumeBytes(maxLen)
        const mode = recvContinueMode(forceStop, terminal, nonBlock, waitAll, ep.queuedBytes)
        return doneReply(0, data.byteLength, mode, 0, 0, data)
      },
    )
  } finally {
    tracker.stop()
  }
}

function partialCommitEligible(
  ep: KernelSocketEndpoint,
  tracker: Pick<WaitAllTracker, "eligible">,
): number {
  if (ep.rights?.reserved || ep.queuedBytes === 0) return 0
  return tracker.eligible()
}

async function runRecvLoop(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  cap: number,
  nonBlock: boolean,
  waitAll: boolean,
  timed: boolean,
  deadline: number,
  eofStopAfter: number,
  tracker: Pick<WaitAllTracker, "record" | "eligible">,
  commitBytes: (maxLen: number, forceStop: boolean, terminal: boolean) => ReplySpec,
): Promise<ReplySpec> {
  const commit = (max: number, force: boolean, terminal: boolean) => {
    if (ep.rights?.reserved) return doneReply(EAGAIN)
    if (ep.rights?.pending) {
      const before = ep.rights.prefix(ep.recvHeadOffset)
      if (!before)
        return receiveRights(lane, control, ep, max, eofStopAfter !== NET_RECV_STOP, timed)
      return commitBytes(Math.min(before, max), force || before <= max, terminal)
    }
    return commitBytes(max, force, terminal)
  }
  const target = waitAll ? cap : 1
  for (;;) {
    const abort = parkedOpGuard(lane, control, ep, timed)
    if (abort) {
      const eligible = partialCommitEligible(ep, tracker)
      if (abort.kind !== NET_REPLY_DONE && eligible > 0) return commit(eligible, true, false)
      return abort
    }
    if (timed && performance.now() >= deadline) {
      const eligible = partialCommitEligible(ep, tracker)
      if (eligible > 0) return commit(eligible, true, false)
      return doneReply(EAGAIN)
    }
    const terminal = isEndpointTerminal(ep)
    if (
      !ep.rights?.reserved &&
      (ep.rights?.pending ||
        ep.queuedBytes >= target ||
        (ep.queuedBytes > 0 && (nonBlock || terminal)))
    ) {
      return commit(cap, false, terminal)
    }
    if (ep.queuedBytes === 0 && terminal) {
      return recvTerminalReply(ep, eofStopAfter, lane.recvCallDeadline?.moved)
    }
    if (nonBlock) return doneReply(EAGAIN)
    tracker.record()
    const waitRes = await waitForProgress(lane, control, ep, timed, deadline)
    if (waitRes === EndpointWake.Changed) continue
    const closed = recvWaitClosedReply(lane, ep)
    if (closed) return closed
    const eligible = partialCommitEligible(ep, tracker)
    if (eligible > 0) return commit(eligible, true, false)
    return waitRes
  }
}

function parkedOpGuard(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  timed: boolean,
): ReplySpec | undefined {
  if (ep.fdsClosed) return doneReply(EBADF)
  if (lane.detached) return doneReply(ECANCELED)
  if (isOpCancelled(lane, control)) return restartReply(timed)
  return undefined
}

function recvWaitClosedReply(lane: AttachedLane, ep: KernelSocketEndpoint): ReplySpec | undefined {
  if (ep.fdsClosed) return doneReply(EBADF)
  if (lane.detached) return doneReply(ECANCELED)
  return undefined
}

/** The next frame of a peek too large for one lane frame. */
export function opPeekNext(lane: AttachedLane, chunkCap: number): ReplySpec {
  if (lane.detached || lane.forkFenced) return doneReply(ECANCELED)
  const peek = lane.peekState
  if (!peek) return doneReply(EINVAL)
  const remaining = peek.bytes.byteLength - peek.offset
  const take = Math.max(0, Math.min(remaining, chunkCap, NET_LANE_PAYLOAD_BYTES))
  const slice = peek.bytes.subarray(peek.offset, peek.offset + take)
  peek.offset += take
  if (peek.offset >= peek.bytes.byteLength) lane.peekState = undefined
  return doneReply(0, take, peek.bytes.byteLength - peek.offset, 0, 0, slice)
}
