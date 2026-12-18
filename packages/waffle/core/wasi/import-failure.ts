// How a host import turns a thrown error into the errno the guest sees.
import { EIO } from "../control/errno.js"
import { leavesImport } from "../control/handler-error.js"
import { isInstance } from "../../proc/intrinsics/core.js"
import { FilesystemError } from "../filesystem.js"
import { ExecutionUnwind } from "../unwind.js"
import { encoder, type WasiOptions } from "./constants.js"

/**
 * The positive WASI errno for an error thrown by import `name`. Guest exit, a default signal
 * action, a stack overflow and whatever left a signal handler rethrow. A filesystem error keeps its errno. Anything
 * else is reported on the diagnostic stream and becomes `EIO`.
 */
export function importFailureErrno(
  opts: Pick<WasiOptions, "diagnostic" | "stderr">,
  name: string,
  error: unknown,
): number {
  if (leavesImport(error) || isInstance(error, ExecutionUnwind)) throw error
  if (isInstance(error, FilesystemError)) return error.errno
  ;(opts.diagnostic ?? opts.stderr)(encoder.encode(`[wasi] ${name} failed: ${String(error)}\n`))
  return EIO
}
