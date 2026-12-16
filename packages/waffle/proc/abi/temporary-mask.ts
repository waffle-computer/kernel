// The temporary signal mask of the waits that take one (`epoll_pwait`, `ppoll`), as Linux's
// `set_user_sigmask` and `restore_saved_sigmask_unless` do: the mask is installed before the wait,
// handlers that the wait lets in run under it, and a normal return restores the caller's mask.
import { ENOSYS } from "../../core/control/errno.js"
import { isInstance } from "../intrinsics.ts"
import { ProcessError } from "../types.js"
import type { SignalHandlerBackend } from "./signal-handlers.js"

/** What an interruptible import returns when a Phase 1 fork landing became pending. */
export const FORK_LANDING_PENDING = 1

export type TemporaryMaskEntry =
  | { readonly error: number }
  | { readonly error?: undefined; readonly previous: bigint | undefined }

/** A mask change the backend refuses (`ProcessError`) is the import's negative errno. */
function refusedMaskErrno(error: unknown): number {
  if (isInstance(error, ProcessError)) return -error.errno
  throw error
}

function swapMask(backend: SignalHandlerBackend, mask: bigint) {
  try {
    return backend.swapTemporaryMask?.(mask)
  } catch (error) {
    // An own-memory member refuses to unblock a catchable signal.
    return { result: refusedMaskErrno(error) }
  }
}

function restoreMask(backend: SignalHandlerBackend, previous: bigint): number {
  try {
    return backend.restoreTemporaryMask?.(previous) ?? 0
  } catch (error) {
    return refusedMaskErrno(error)
  }
}

/**
 * Install `mask` for the wait (the process mask on the main image, the thread's own on a
 * secondary). An `undefined` mask installs nothing. `previous` is the mask to restore.
 */
export function enterTemporaryMask(
  backend: SignalHandlerBackend,
  mask: bigint | undefined,
): TemporaryMaskEntry {
  if (mask === undefined) return { previous: undefined }
  const swap = swapMask(backend, mask)
  if (!swap) return { error: -ENOSYS }
  if (swap.result !== 0) return { error: swap.result }
  return { previous: swap.previous }
}

/**
 * A normal return: restore the caller's mask, then deliver what it lets through before the
 * import returns `result`. A `siglongjmp` out of a handler never reaches here, so it keeps the
 * temporary mask, as on Linux.
 */
export function leaveTemporaryMask(
  backend: SignalHandlerBackend,
  previous: bigint | undefined,
  result: number,
): number {
  if (previous !== undefined) {
    const restoreErr = restoreMask(backend, previous)
    if (restoreErr !== 0) return restoreErr
    backend.dispatchIfDeliverable?.()
  }
  return backend.hasPendingLanding() ? FORK_LANDING_PENDING : result
}
