import {
  E2BIG,
  EACCES,
  EAGAIN,
  EBADF,
  ECANCELED,
  ECHILD,
  EINVAL,
  EIO,
  ENOMEM,
  ENOTSUP,
  ENOTTY,
  EPERM,
  ESRCH,
} from "./errno.ts"
import {
  ErrorConstructor,
  isInstance,
  objectFreeze,
  rethrowStackExhaustion,
} from "../../proc/intrinsics/core.ts"

/** Marks a `ProcessError` of any copy of this module that a Worker has loaded. */
const PROCESS_ERROR = Symbol.for("waffle.process-error")

export class ProcessError extends Error {
  override readonly name: string = "ProcessError"
  readonly errno: number
  constructor(errno: number, message: string, options?: ErrorOptions) {
    super(message, options)
    this.errno = errno
  }
  get [PROCESS_ERROR](): true {
    return true
  }
}
/**
 * Whether `error` is a `ProcessError`, also one of another copy of the class. `waffle()` gives each
 * device file its own copy, and errors cross between it and the program Worker's main file.
 */
export function isProcessError(error: unknown): error is ProcessError {
  try {
    return isInstance(error, ErrorConstructor) && PROCESS_ERROR in error
  } catch (failure) {
    rethrowStackExhaustion(failure)
    return false
  }
}
/**
 * A process's revocation hook and its exit notice both failed. `errors` keeps both, revocation
 * first. A guest sees the notice's failure, which is what it saw before the hook was isolated.
 */
export class ExitCompletionError extends AggregateError {
  override readonly name = "ExitCompletionError"
  readonly notice: unknown
  constructor(revocation: unknown, notice: unknown) {
    super([revocation, notice], "process revocation and exit notice both failed")
    this.notice = notice
  }
}
export const ProcessErrno = objectFreeze({
  TOOBIG: E2BIG,
  ACCES: EACCES,
  AGAIN: EAGAIN,
  BADF: EBADF,
  CANCELED: ECANCELED,
  CHILD: ECHILD,
  INVAL: EINVAL,
  IO: EIO,
  NOMEM: ENOMEM,
  NOTSUP: ENOTSUP,
  NOTTY: ENOTTY,
  PERM: EPERM,
  SRCH: ESRCH,
})
