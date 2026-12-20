import { leavesImport } from "../../core/control/handler-error.js"
import { ENOMEM } from "../../core/control/errno.js"
import { ExitCompletionError } from "../../core/control/errors.js"
import { FilesystemError } from "../../core/filesystem.js"
import { isFailedAllocation, isInstance, rethrowStackExhaustion } from "../intrinsics.ts"
import { ProcessError } from "../types.js"

/**
 * The positive errno a `runtime_proc` import returns for a host error. Anything else is thrown
 * again: guest exit, a stack overflow, whatever left a signal handler, a broken fork landing, or a
 * bug in the runtime, which fails the Worker with its stack. The checks are captured: guest code in
 * this realm could otherwise replace `RangeError` and turn every error into an errno.
 */
export function hostErrorErrno(caught: unknown): number {
  if (leavesImport(caught)) throw caught
  // When both exit completion callbacks fail, the guest sees the notice's errno.
  const error = isInstance(caught, ExitCompletionError) ? caught.notice : caught
  rethrowStackExhaustion(error)
  if (isInstance(error, ProcessError) || isInstance(error, FilesystemError)) return error.errno
  if (isFailedAllocation(error)) return ENOMEM
  throw caught
}
