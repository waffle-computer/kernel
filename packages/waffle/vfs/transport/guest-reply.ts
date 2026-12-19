import {
  atomicsLoad,
  atomicsStore,
  atomicsCompareExchange,
  Uint8ArrayConstructor,
} from "../../proc/intrinsics/core.js"
import { typedArrayByteLength, typedArrayCopy } from "../../proc/intrinsics/host.js"
import type { DiagnosticDeadline } from "../../core/control/diagnostic.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import type { TerminalReply } from "./guest-client-encoding.js"
import { ringGuestDoorbell } from "./guest-request.js"
import type { LaneReleaseSection } from "./release-section.js"
import {
  type LaneView,
  WORD_REPLY_INCARNATION,
  WORD_FRAME_SEQ,
  WORD_ERRNO,
  ERRNO_OWNER_LOST,
  WORD_FRAME_LEN,
  WORD_RES_LO,
  WORD_RES_HI,
  loadI64,
  LANE_PAYLOAD_BYTES,
  WORD_REPLY_EPOCH,
  WORD_REPLY_FLAGS,
  WORD_STATE,
  LaneState,
  WORD_GUEST_FRAME_SEQ,
} from "./lane-layout.js"
export function assertFrameMatch(
  ctrl: Int32Array,
  budget: DiagnosticDeadline | undefined,
  inc: number,
  expectedFrameSeq: number,
): void {
  const replyInc = atomicsLoad(ctrl, WORD_REPLY_INCARNATION)
  const frameSeq = atomicsLoad(ctrl, WORD_FRAME_SEQ)
  if (replyInc !== inc || frameSeq !== expectedFrameSeq) {
    budget?.quarantine("invalid diagnostic frame sequence")
    throw new VfsErrnoError(Errno.EIO, "VFS transport frame sequence/incarnation mismatch")
  }
}

export function terminalReply(
  view: LaneView,
  inc: number,
  releases: LaneReleaseSection,
  budget?: DiagnosticDeadline,
): TerminalReply {
  const ctrl = view.ctrl
  const errno = atomicsLoad(ctrl, WORD_ERRNO)
  if (errno === ERRNO_OWNER_LOST) throw new VfsOwnerLostError()
  if (atomicsLoad(ctrl, WORD_REPLY_INCARNATION) !== inc) {
    budget?.quarantine("invalid diagnostic reply incarnation")
    throw new VfsErrnoError(Errno.EIO, "VFS transport terminal reply incarnation mismatch")
  }
  const res = loadI64(ctrl, WORD_RES_LO, WORD_RES_HI)
  const length = atomicsLoad(ctrl, WORD_FRAME_LEN)
  if (budget && (length < 0 || length > LANE_PAYLOAD_BYTES || errno < 0))
    budget.quarantine("invalid diagnostic filesystem reply")
  const len = length < 0 ? 0 : length
  const payload = new Uint8ArrayConstructor(len > LANE_PAYLOAD_BYTES ? LANE_PAYLOAD_BYTES : len)
  typedArrayCopy(payload, 0, view.payload, 0, typedArrayByteLength(payload))
  const replyFlags = releases.claim(ctrl, atomicsLoad(ctrl, WORD_REPLY_FLAGS))
  const replyEpoch = atomicsLoad(ctrl, WORD_REPLY_EPOCH)
  atomicsStore(ctrl, WORD_STATE, LaneState.IDLE)
  return { errno, res, payload, replyFlags, replyEpoch }
}

export function ackReadFrame(
  view: LaneView,
  port: MessagePort,
  inc: number,
  expectedSeq: number,
  onChunk: (chunk: Uint8Array) => void,
): boolean {
  assertFrameMatch(view.ctrl, undefined, inc, expectedSeq)
  const len = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, atomicsLoad(view.ctrl, WORD_FRAME_LEN)))
  const copy = new Uint8ArrayConstructor(len)
  typedArrayCopy(copy, 0, view.payload, 0, len)
  atomicsStore(view.ctrl, WORD_GUEST_FRAME_SEQ, expectedSeq)
  // Mutually exclusive CAS so guest ACK can never overwrite a concurrent terminal DONE/OWNER_LOST!
  const prev = atomicsCompareExchange(
    view.ctrl,
    WORD_STATE,
    LaneState.FRAME_TO_GUEST,
    LaneState.IN_PROGRESS,
  )
  if (prev !== LaneState.FRAME_TO_GUEST) return false
  ringGuestDoorbell(view.ctrl, port)
  onChunk(copy)
  return true
}
