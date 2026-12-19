import {
  atomicsStore,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsNotify,
} from "../../proc/intrinsics/core.js"
import { KickFlag, postPortMessage } from "../../proc/intrinsics/host.js"
import { storeGrantRequirements, type GrantRequirement } from "./grant-requirements.js"
import {
  LaneState,
  WORD_STATE,
  WORD_CANCEL,
  LaneCancel,
  WORD_FRAME_LEN,
  WORD_GUEST_FRAME_SEQ,
  WORD_OPCODE,
  WORD_FLAGS,
  WORD_ARG0_LO,
  WORD_ARG0_HI,
  WORD_ARG1_LO,
  WORD_ARG1_HI,
  WORD_ARG2_LO,
  WORD_ARG2_HI,
  WORD_AUX_LEN,
  GUEST_FRAME_SEQ_START,
  WORD_REQUEST_INCARNATION,
  storeI64,
  WORD_DOORBELL_SEQ,
  WORD_DOORBELL_STATE,
  DoorbellState,
  WORD_KICK_ARMED,
} from "./lane-layout.js"

/** Publish the arguments and descriptor checks before making the request visible. */
export function writeRequestHeader(
  ctrl: Int32Array,
  inc: number,
  opcode: number,
  flags: number,
  arg0: bigint,
  arg1: bigint,
  arg2: bigint,
  frameLen: number,
  auxLen: number,
  requirements: readonly GrantRequirement[],
): void {
  atomicsStore(ctrl, WORD_OPCODE, opcode)
  atomicsStore(ctrl, WORD_FLAGS, flags)
  storeI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI, arg0)
  storeI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI, arg1)
  storeI64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI, arg2)
  atomicsStore(ctrl, WORD_FRAME_LEN, frameLen)
  atomicsStore(ctrl, WORD_AUX_LEN, auxLen)
  atomicsStore(ctrl, WORD_CANCEL, LaneCancel.NONE)
  atomicsStore(ctrl, WORD_GUEST_FRAME_SEQ, GUEST_FRAME_SEQ_START)
  storeGrantRequirements(ctrl, requirements)
  atomicsStore(ctrl, WORD_REQUEST_INCARNATION, inc)
  atomicsStore(ctrl, WORD_STATE, LaneState.REQUEST_READY)
}

export function ringGuestDoorbell(ctrl: Int32Array, port: MessagePort): void {
  atomicsAdd(ctrl, WORD_DOORBELL_SEQ, 1)
  const prev = atomicsCompareExchange(
    ctrl,
    WORD_DOORBELL_STATE,
    DoorbellState.IDLE,
    DoorbellState.SCHEDULED,
  )
  if (prev === DoorbellState.IDLE) atomicsNotify(ctrl, WORD_DOORBELL_STATE, 1)
  if (
    atomicsCompareExchange(ctrl, WORD_KICK_ARMED, KickFlag.ARMED, KickFlag.DISARMED) ===
    KickFlag.ARMED
  ) {
    postPortMessage(port, 0)
  }
}
