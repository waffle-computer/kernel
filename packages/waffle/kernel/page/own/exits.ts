/** How a program ended, in the words of the public types. */
import { failures, type StartFailure } from "../../../proc/start-errno.ts"
import type { ProcessExit, ProcessExitKind } from "../../../proc/types.ts"
import { ChildCode } from "../../abi/wire.ts"
import { codeOf, startErrnoOf, valueOf } from "../../abi/child-status.ts"

const Kind = {
  EXITED: "exited",
  SIGNALED: "signaled",
  START_FAILED: "start-failed",
} as const satisfies typeof ProcessExitKind
/** What a shell adds to the number of a signal. */
const SIGNALED = 128

/** `status` is the word that the tables keep for a process that is over. */
export function exitOf(status: number): ProcessExit {
  const errno = startErrnoOf(status)
  if (errno !== 0) return startFailure(errno)
  const code = valueOf(status)
  if (codeOf(status) === ChildCode.EXITED) return { kind: Kind.EXITED, code, status: code }
  return { kind: Kind.SIGNALED, code, status: SIGNALED + code }
}
/** For a program that never began. Reasons that those types have no name for are an `EIO`. */
export function startFailure(errno: number): ProcessExit {
  const names = Object.keys(failures) as StartFailure[]
  const error = names.find((name) => failures[name].wasi === errno) ?? "EIO"
  return { kind: Kind.START_FAILED, code: failures[error].code, error, status: null }
}
