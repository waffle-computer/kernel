// `runtime_proc.ppoll`: `poll_oneoff` under a temporary signal mask, for libc's `ppoll` and
// `pselect`. See docs/host-abi.md#masked-poll.
import { EFAULT, EINTR, SUCCESS } from "../../core/control/errno.js"
import { SIGSET_BYTES } from "../../core/control/signal-restart.js"
import type { WasiState } from "../../core/wasi/constants.js"
import { importFailureErrno } from "../../core/wasi/import-failure.js"
import {
  preparePollOneoff,
  waitPreparedPoll,
  type PreparedPoll,
} from "../../core/wasi/poll-locks.js"
import { dataViewGetBigUint64, isInstance } from "../intrinsics.ts"
import { ProcessError } from "../types.js"
import type { SignalHandlerBackend } from "./signal-handlers.js"
import { enterTemporaryMask, FORK_LANDING_PENDING, leaveTemporaryMask } from "./temporary-mask.js"

const PPOLL_IMPORT = "runtime_proc.ppoll"

/** The optional mask, read before any wait. `null` means the 8 bytes lie outside memory. */
function readPollMask(state: WasiState, sigmaskPtr: number): bigint | undefined | null {
  if (sigmaskPtr === 0) return undefined
  const view = state.memory.view()
  if (sigmaskPtr + SIGSET_BYTES > view.byteLength) return null
  return dataViewGetBigUint64(view, sigmaskPtr, true)
}

/**
 * The wait's positive WASI errno or result. A failed wait still returns through the caller's
 * mask restore; guest exit and a handler's `siglongjmp` rethrow and never restore it.
 */
function waitMasked(state: WasiState, prepared: PreparedPoll, masked: boolean): number {
  try {
    return waitPreparedPoll(state, prepared, { postEffect: !masked, readyBeforeSignal: masked })
  } catch (error) {
    if (isInstance(error, ProcessError)) return error.errno
    return importFailureErrno(state.opts, PPOLL_IMPORT, error)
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
