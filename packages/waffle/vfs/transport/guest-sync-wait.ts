import { atomicsLoad, atomicsStore, atomicsWait, workerWrites } from "../../proc/intrinsics/core.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { ReadScatter } from "./read-scatter.js"
import { LaneWaitEnd, pollActive, type SyncWaitControl } from "./guest-client-encoding.js"
import {
  LaneState,
  WORD_OWNER_EPOCH,
  WORD_STATE,
  WORD_WAIT_SEQ,
  type LaneView,
} from "./lane-layout.js"

/** The guest lane a cancellable synchronous wait parks on and cancels. */
export interface CancellableLane {
  readonly view: LaneView
  readonly ownerEpoch: number
  requestCancel(withdraw?: boolean): void
}

/**
 * Park untimed on the per-Worker park word (or lane wait sequence without one), cancelling the
 * kernel call once a signal, job-stop, or fatal unwind arrives. Fatal unwinds rethrow only after
 * the kernel settles, and job-stop parks only after the lane returns to IDLE (I10).
 */
export function waitCancellableSync(
  lane: CancellableLane,
  park: Int32Array | undefined,
  control: SyncWaitControl,
  resumingDownload: boolean,
): { readonly state: number; readonly stoppedByJob: boolean } {
  const ctrl = lane.view.ctrl
  let unwind: { readonly error: unknown } | undefined
  let cancelled = false
  let stoppedByJob = false
  while (true) {
    const seq = park ? atomicsLoad(park, 0) : atomicsLoad(ctrl, WORD_WAIT_SEQ)
    const st = settledLaneState(lane)
    if (st !== undefined) {
      rethrowIfUnwound(ctrl, st, unwind)
      return { state: st, stoppedByJob }
    }
    if (!cancelled) {
      const trigger = pollCancelTrigger(lane, control, resumingDownload)
      unwind = trigger.unwind
      cancelled = trigger.cancelled
      stoppedByJob = trigger.stoppedByJob
    }
    if (park) atomicsWait(park, 0, seq)
    else atomicsWait(ctrl, WORD_WAIT_SEQ, seq)
  }
}

function rethrowIfUnwound(
  ctrl: Int32Array,
  state: number,
  unwind: { readonly error: unknown } | undefined,
): void {
  if (!unwind) return
  if (state === LaneState.DONE) atomicsStore(ctrl, WORD_STATE, LaneState.IDLE)
  throw unwind.error
}

function pollCancelTrigger(
  lane: CancellableLane,
  control: SyncWaitControl,
  resumingDownload: boolean,
): {
  readonly unwind: { readonly error: unknown } | undefined
  readonly cancelled: boolean
  readonly stoppedByJob: boolean
} {
  const unwind = pollActive(control)
  const stopped = control.isJobStopped?.() === true
  // A guest without a dispatcher leaves a non-ending signal pending. Once the
  // kernel identified a download, only an end request should withdraw it again.
  const interrupted =
    resumingDownload && control.downloadInterruptPending
      ? control.downloadInterruptPending()
      : control.interruptPending?.() === true
  const cancelled = unwind !== undefined || stopped || interrupted
  if (cancelled) lane.requestCancel(!unwind && (stopped || Boolean(control.signalsEndDownload)))
  return {
    unwind,
    cancelled,
    stoppedByJob: cancelled && stopped && unwind === undefined && !interrupted,
  }
}

function settledLaneState(lane: CancellableLane): number | undefined {
  const ctrl = lane.view.ctrl
  const st = atomicsLoad(ctrl, WORD_STATE)
  if (st === LaneState.DONE || st === LaneState.FRAME_TO_GUEST || st === LaneState.OWNER_LOST) {
    return st
  }
  if (atomicsLoad(ctrl, WORD_OWNER_EPOCH) !== lane.ownerEpoch) return LaneState.OWNER_LOST
  return undefined
}

/** Read the sequence before flushing so release cannot strand a completed prefix. */
export function waitForNonActiveSync(
  lane: CancellableLane,
  park: Int32Array | undefined,
  scatter?: ReadScatter,
): number {
  const word = park ?? lane.view.ctrl
  const index = park ? 0 : WORD_WAIT_SEQ
  for (;;) {
    const seq = atomicsLoad(word, index)
    if (scatter) workerWrites?.acknowledgeDrain()
    scatter?.flushIfReleased()
    const state = settledLaneState(lane)
    if (state !== undefined) return state
    atomicsWait(word, index, seq)
  }
}

/** Park until the kernel acknowledges attachment, preserving the caller's interrupt policy. */
export function waitUntilSync(
  ctrl: Int32Array,
  park: Int32Array | undefined,
  ready: () => boolean,
  control: SyncWaitControl | undefined,
  ends: LaneWaitEnd,
): void {
  const word = park ?? ctrl
  const index = park ? 0 : WORD_WAIT_SEQ
  for (;;) {
    const seq = atomicsLoad(word, index)
    if (ready()) return
    const unwind = control && pollActive(control)
    if (unwind) throw unwind.error
    if (control?.isJobStopped?.()) {
      control.parkIfJobStopped?.()
      continue
    }
    if (ends === LaneWaitEnd.INTERRUPTIBLE && control?.interruptPending?.())
      throw new VfsErrnoError(Errno.EINTR, "VFS call interrupted while awaiting lane attach")
    atomicsWait(word, index, seq)
  }
}
