// `runtime_proc.ppoll`: `poll_oneoff` under a temporary signal mask, for libc's `ppoll` and
// `pselect`. See docs/host-abi.md#masked-poll.
import { EFAULT, EINTR, SUCCESS } from "../../core/control/errno.js"
import { forgetHandlerError } from "../../core/control/handler-error.js"
import { SIGSET_BYTES } from "../../core/control/signal-restart.js"
import type { WasiState } from "../../core/wasi/constants.js"
import {
  preparePollOneoff,
  waitPreparedPoll,
  type PreparedPoll,
} from "../../core/wasi/poll-locks.js"
import { dataViewGetBigUint64 } from "../intrinsics.ts"
import { hostErrorErrno } from "./host-error.js"
import type { SignalHandlerBackend } from "./signal-handlers.js"
import { enterTemporaryMask, FORK_LANDING_PENDING, leaveTemporaryMask } from "./temporary-mask.js"

/** The optional mask, read before any wait. `null` means the 8 bytes lie outside memory. */
function readPollMask(state: WasiState, sigmaskPtr: number): bigint | undefined | null {
  if (sigmaskPtr === 0) return undefined
  const view = state.memory.view()
  if (sigmaskPtr + SIGSET_BYTES > view.byteLength) return null
  return dataViewGetBigUint64(view, sigmaskPtr, true)
}

/**
 * The wait's positive WASI errno or result. A host error becomes its errno here, so it returns
 * through the caller's mask restore. Every other throw propagates: nothing may write or wait
 * while the mask is installed.
 */
function waitMasked(state: WasiState, prepared: PreparedPoll, masked: boolean): number {
  try {
    return waitPreparedPoll(state, prepared, { postEffect: !masked, readyBeforeSignal: masked })
  } catch (error) {
    const errno = hostErrorErrno(error)
    if (errno === undefined) throw error
    return errno
  }
}

/**
 * Run `poll_oneoff`'s records under `sigmask` (`0` for none). Returns `0`, a negative WASI errno,
 * or `1` when a Phase 1 fork landing became pending. The records and the mask validate before
 * the mask changes; a handler the mask lets in runs under it and the call returns `-EINTR`.
 */
export function runMaskedPoll(
  state: WasiState,
  backend: SignalHandlerBackend,
  inPtr: number,
  outPtr: number,
  nsubs: number,
  neventsPtr: number,
  sigmaskPtr: number,
): number {
  forgetHandlerError()
  const prepared = preparePollOneoff(state, inPtr, outPtr, nsubs, neventsPtr)
  if (typeof prepared === "number") return -prepared
  const tempMask = readPollMask(state, sigmaskPtr)
  if (tempMask === null) return -EFAULT
  const mask = enterTemporaryMask(backend, tempMask)
  if (mask.error !== undefined) return mask.error
  // Without a mask, delivery after a result is poll_oneoff's own; with one, it waits for the
  // caller's mask to come back. Only then can a ready descriptor leave the signal pending.
  const result = waitMasked(state, prepared, mask.previous !== undefined)
  if (result === EINTR && backend.hasPendingLanding()) return FORK_LANDING_PENDING
  return leaveTemporaryMask(backend, mask.previous, result === SUCCESS ? 0 : -result)
}
