import { Errno, VfsErrnoError, isVfsErrnoError, type ErrnoCode } from "../errno.js"

/** Several causes as one error, naming each. */
class CombinedFailure extends VfsErrnoError {
  constructor(
    readonly errors: readonly unknown[],
    context: string,
  ) {
    super(causesErrno(errors), describeCauses(errors, context))
  }
}

/**
 * Throw what failed: a lone cause as it is, so its code and message reach the caller, and several
 * as one error naming each. Steps that failed for one cause share its error, which counts once,
 * also when one of them already combined it with others.
 */
export function throwFailures(failures: readonly unknown[], message: string): void {
  const causes = distinctCauses(failures)
  if (causes.length === 0) return
  if (causes.length === 1) throw causes[0]
  throw new CombinedFailure(causes, message)
}

/** What failed for one workspace, for a caller who asked about all of them. */
export function workspaceFailure(workspace: string, failures: readonly unknown[]): VfsErrnoError {
  const causes = distinctCauses(failures)
  return new VfsErrnoError(causesErrno(causes), describeCauses(causes, `Workspace ${workspace}`))
}

function distinctCauses(failures: readonly unknown[]): readonly unknown[] {
  return Array.from(new Set(failures.flatMap(causesOf)))
}

/** The code of the first cause that has one, or `EIO`. */
function causesErrno(causes: readonly unknown[]): ErrnoCode {
  return causes.find(isVfsErrnoError)?.errno ?? Errno.EIO
}

function describeCauses(causes: readonly unknown[], context: string): string {
  return `${context}: ${causes.map(causeMessage).join("; ")}`
}

function causesOf(failure: unknown): readonly unknown[] {
  return failure instanceof CombinedFailure ? failure.errors : [failure]
}

function causeMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
