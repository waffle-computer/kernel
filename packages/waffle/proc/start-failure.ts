import { EAGAIN, EIO, EMFILE, ENFILE, ENOMEM, ENOSPC } from "../core/control/errno.js"
import {
  isFailedAllocation,
  objectHasOwn,
  objectKeys,
  RangeErrorConstructor,
} from "./intrinsics.ts"
import { leavesImport } from "../core/control/handler-error.js"
import { ExecutionUnwind } from "../core/unwind.js"
import { FilesystemError } from "../core/filesystem.js"
import { isProcessError } from "../core/control/errors.js"
import { ProcessExitKind, ProcessError, type ProcessExit } from "./types.ts"

import { failures, type StartFailure } from "./start-errno.ts"
import { startErrorMessage, errorInstance } from "./start-diagnostic.ts"
export { ExecutableFormatError, startFailureErrno, type StartFailure } from "./start-errno.ts"

const failureNames = objectKeys(failures) as StartFailure[]

/** Indexed, so a guest that replaced Array.prototype.find cannot break start-failed classification. */
function failureByWasi(wasi: number | undefined): StartFailure | undefined {
  if (wasi === undefined) return undefined
  for (let index = 0; index < failureNames.length; index++) {
    const name = failureNames[index]!
    if (failures[name].wasi === wasi) return name
  }
  return undefined
}

/** A failed allocation, or a `RangeError` of our own for one, such as `WafflifyMemoryError`. */
export const outOfMemory = (error: unknown): boolean =>
  isFailedAllocation(error) || errorInstance(error, RangeErrorConstructor)

/** Only explicit executable defects mean ENOEXEC, never arbitrary loader/host errors. */
export function startFailure(
  error: unknown,
): Extract<ProcessExit, { kind: typeof ProcessExitKind.START_FAILED }> {
  let name: unknown
  try {
    name = (error as { code?: unknown } | null)?.code
  } catch {
    // A diagnostic accessor must not replace the original startup failure.
  }
  const wasi =
    isProcessError(error) || errorInstance(error, FilesystemError) ? error.errno : undefined
  let failure = failureByWasi(wasi)
  if (outOfMemory(error) || wasi === ENOMEM) failure = "ENOMEM"
  else if (wasi === EAGAIN || wasi === EMFILE || wasi === ENFILE || wasi === ENOSPC)
    failure = "EAGAIN"
  else if (failure === undefined && typeof name === "string" && objectHasOwn(failures, name))
    failure = name as StartFailure
  failure ??= "EIO"
  return {
    kind: ProcessExitKind.START_FAILED,
    code: failures[failure].code,
    error: failure,
    status: null,
  }
}

/** Reservation failures remain spawn syscall errors, not collectable child outcomes. */
export function spawnError(error: unknown): ProcessError {
  if (leavesImport(error) || errorInstance(error, ExecutionUnwind)) throw error
  if (errorInstance(error, ProcessError) && error.errno !== ENFILE) return error
  const errno = spawnFailureErrno(error)
  return new ProcessError(errno, startErrorMessage(error), { cause: error })
}

function spawnFailureErrno(error: unknown): number {
  if (outOfMemory(error)) return ENOMEM
  if (!errorInstance(error, ProcessError) && !errorInstance(error, FilesystemError)) return EIO
  return error.errno === EMFILE || error.errno === ENFILE || error.errno === ENOSPC
    ? EAGAIN
    : error.errno
}
