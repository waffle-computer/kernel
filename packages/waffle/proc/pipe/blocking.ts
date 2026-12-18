import type { HoldWhile } from "../../core/descriptors.js"
import { atomicsLoad, atomicsWait, performanceNow } from "../intrinsics.ts"
import { PipeErrno } from "./control.js"

/** How often a waiting call looks again when its pipe shares no wake word with its process. */
const WAKE_POLL_MS = 10
/** How long a call waits before it asks the kernel to hold its descriptor. */
const HOLD_AFTER_MS = 1

interface PipeCaller {
  readonly checkActive?: () => void
  readonly interrupted?: () => boolean
  readonly sharedDirectoryWake: boolean
}

/**
 * Repeat `operation` until it moves bytes, fails or is interrupted, sleeping on `notification`.
 *
 * `held` keeps the descriptor open for the rest of the call. It costs a kernel request, so the call
 * first waits `HOLD_AFTER_MS` without it: most waits between threads end sooner.
 */
export function blockOnPipe(
  notification: Int32Array,
  caller: PipeCaller,
  operation: () => number,
  held?: HoldWhile,
): number {
  let holdAt: number | undefined
  for (;;) {
    const observed = atomicsLoad(notification, 0)
    caller.checkActive?.()
    const result = operation()
    if (result !== -PipeErrno.AGAIN) return result
    if (caller.interrupted?.()) return -PipeErrno.INTR
    if (!held) {
      atomicsWait(notification, 0, observed, caller.sharedDirectoryWake ? undefined : WAKE_POLL_MS)
      continue
    }
    const now = performanceNow()
    holdAt ??= now + HOLD_AFTER_MS
    if (now >= holdAt) return held(() => blockOnPipe(notification, caller, operation))
    atomicsWait(notification, 0, observed, holdAt - now)
  }
}
