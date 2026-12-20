import { EAGAIN } from "../../core/control/errno.js"
import type { DiagnosticDeadline } from "../../core/control/diagnostic.js"
import {
  NumberConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsWait,
  isInstance,
} from "../../proc/intrinsics/core.js"
import { typedArrayByteLength } from "../../proc/intrinsics/host.js"
import { Errno } from "../errno.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import type { LaneUse } from "./lane-use.js"
import type { TerminalReply } from "./guest-client-encoding.js"
import { assertFrameMatch } from "./guest-reply.js"
import {
  EndpointIoOp,
  LaneState,
  ReplyFlagBit,
  VfsOpcode,
  WORD_REQUEST_INCARNATION,
  WORD_STATE,
  WORD_WAIT_SEQ,
  WriteFlag,
} from "./lane-layout.js"

export function decodeDiagnosticWriteReply(
  reply: TerminalReply,
  total: number,
  budget: DiagnosticDeadline,
  unwrap: (reply: TerminalReply) => { readonly res: bigint },
): number {
  if (typedArrayByteLength(reply.payload)) budget.quarantine("invalid diagnostic file payload")
  if (reply.errno === Errno.EAGAIN && reply.replyFlags === ReplyFlagBit.WRITE_REFUSED) {
    budget.refused()
    return -EAGAIN
  }
  const count = NumberConstructor(unwrap(reply).res)
  if (count <= 0 || count > total || reply.replyFlags)
    budget.quarantine("invalid diagnostic file count")
  return count
}

export function runDiagnosticLaneSync<T>(
  budget: DiagnosticDeadline,
  use: LaneUse,
  acquire: () => number,
  waitAttach: () => void,
  run: (inc: number) => T,
  resumeWrites: () => void,
): T {
  let acquired = false
  try {
    const inc = acquire()
    acquired = true
    waitAttach()
    const result = run(inc)
    use.end()
    return result
  } catch (error) {
    if (acquired) {
      use.cutOff = error
      use.keepsCutOff(error)
    }
    if (isInstance(error, VfsOwnerLostError)) budget.quarantine("diagnostic attachment lost")
    throw error
  } finally {
    if (acquired) resumeWrites()
  }
}

export function prepareDiagnosticWriteFrame(
  ctrl: Int32Array,
  budget: DiagnosticDeadline,
  inc: number,
  expectedSeq: number,
  admitted: () => boolean,
  assertLive: () => void,
  waitReply: () => void,
  abandon: () => void,
): boolean {
  if (!admitted() || !budget.remaining()) {
    waitReply()
    return false
  }
  try {
    assertLive()
    assertFrameMatch(ctrl, budget, inc, expectedSeq)
    return true
  } catch (error) {
    abandon()
    throw error
  }
}

export function waitDiagnosticAttach(
  ctrl: Int32Array,
  park: Int32Array | undefined,
  budget: DiagnosticDeadline,
  checkAttachReady: () => boolean,
): void {
  const word = park ?? ctrl
  const index = park ? 0 : WORD_WAIT_SEQ
  for (;;) {
    const sequence = atomicsLoad(word, index)
    if (checkAttachReady()) return
    budget.check()
    atomicsWait(word, index, sequence, budget.remaining())
  }
}

export function recordDiagnosticSubmit(
  budget: DiagnosticDeadline,
  opcode: number,
  flags: number,
  arg2: bigint,
  frameLen: number,
): void {
  if (opcode === VfsOpcode.WRITE && flags === WriteFlag.DIAGNOSTIC) {
    budget.submitting(NumberConstructor(arg2))
    return
  }
  if (opcode === VfsOpcode.ENDPOINT_IO && flags === EndpointIoOp.WRITE) {
    budget.submitting(frameLen)
  }
}

/** Only the publishing attachment can withdraw a still-pending request. Once claimed, the
 * kernel owns settlement, even if the reporting Worker can no longer wait for its reply. */
export function waitDiagnosticReply(
  ctrl: Int32Array,
  park: Int32Array | undefined,
  inc: number,
  budget: DiagnosticDeadline,
  attached: () => boolean,
  cancel: () => void,
  abandon: () => void,
): number {
  const word = park ?? ctrl
  const index = park ? 0 : WORD_WAIT_SEQ
  const verify = () => {
    if (attached() && atomicsLoad(ctrl, WORD_REQUEST_INCARNATION) === inc) return
    abandon()
    budget.quarantine("diagnostic filesystem attachment lost")
  }
  for (;;) {
    const sequence = atomicsLoad(word, index)
    const state = atomicsLoad(ctrl, WORD_STATE)
    verify()
    if (state === LaneState.DONE) return state
    const left = budget.remaining()
    if (!left) break
    if (state === LaneState.FRAME_TO_GUEST) return state
    atomicsWait(word, index, sequence, left)
  }
  verify()
  const previous = atomicsCompareExchange(ctrl, WORD_STATE, LaneState.REQUEST_READY, LaneState.IDLE)
  if (previous === LaneState.REQUEST_READY) {
    budget.refused()
    budget.quarantine("diagnostic filesystem request withdrawn")
  }
  if (previous === LaneState.DONE) return previous
  verify()
  cancel()
  if (atomicsLoad(ctrl, WORD_STATE) === LaneState.DONE && attached()) return LaneState.DONE
  abandon()
  budget.quarantine("diagnostic filesystem request unconfirmed")
}
