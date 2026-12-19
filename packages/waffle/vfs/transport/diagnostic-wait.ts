import type { DiagnosticDeadline } from "../../core/control/diagnostic.js"
import { atomicsCompareExchange, atomicsLoad, atomicsWait } from "../../proc/intrinsics/core.js"
import { LaneState, WORD_REQUEST_INCARNATION, WORD_STATE, WORD_WAIT_SEQ } from "./lane-layout.js"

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
