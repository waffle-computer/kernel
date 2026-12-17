import { ENOMEM } from "../../core/control/errno.js"
import { ExitCompletionError } from "../../core/control/errors.js"
import { FilesystemError } from "../../core/filesystem.js"
import { ProcessError } from "../types.js"

/**
 * The positive errno a `runtime_proc` import returns for a host error. `undefined` means the
 * error must propagate: guest exit, a handler's `siglongjmp`, a broken fork landing, or a bug in
 * the runtime, which fails the Worker with its stack.
 */
export function hostErrorErrno(caught: unknown): number | undefined {
  // When both exit completion callbacks fail, the guest sees the notice's errno.
  const error = caught instanceof ExitCompletionError ? caught.notice : caught
  if (error instanceof ProcessError || error instanceof FilesystemError) return error.errno
  if (error instanceof RangeError) return ENOMEM // Including host buffer allocation.
  return undefined
}
