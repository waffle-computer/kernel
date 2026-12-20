import { DiagnosticDeadline } from "../core/control/diagnostic.js"
import {
  ErrorConstructor,
  isInstance,
  numberIsInteger,
  PromiseConstructor,
  rethrowStackExhaustion,
  scheduleTimeout,
  StringConstructor,
  typedArrayLength,
  typedArraySubarray,
} from "../proc/intrinsics.ts"
import { ProcessErrno, ProcessError } from "../proc/types.js"

export { DIAGNOSTIC_STALL_TIMEOUT_MS } from "../core/control/diagnostic.js"

export function drainDiagnostic(
  bytes: Uint8Array,
  write: (bytes: Uint8Array) => number,
  active: () => boolean = () => true,
): void | Promise<void> {
  return drainWithin(bytes, write, new DiagnosticDeadline(active))
}

/** A positive count is the only proof of progress. Never replay an unconfirmed prefix. */
export function drainWithin(
  bytes: Uint8Array,
  write: (bytes: Uint8Array) => number,
  deadline: DiagnosticDeadline,
): void | Promise<void> {
  let offset = 0
  const size = typedArrayLength(bytes)
  const fail = (errno: number, reason: string): never => {
    const remaining = size - offset
    const uncertain = deadline.uncertain
    const detail = uncertain
      ? `${offset} confirmed, ${uncertain} unconfirmed, ${remaining - uncertain} never submitted`
      : `${remaining} of ${size} diagnostic bytes unwritten`
    throw new ProcessError(errno, `${reason}; ${detail}`)
  }

  const offer = (): number => {
    try {
      deadline.checkProgress()
      return write(typedArraySubarray(bytes, offset))
    } catch (error) {
      rethrowStackExhaustion(error)
      if (isInstance(error, ProcessError)) return fail(error.errno, error.message)
      return fail(
        ProcessErrno.IO,
        `diagnostic write threw (${isInstance(error, ErrorConstructor) ? error.message : StringConstructor(error)})`,
      )
    }
  }
  const step = (): boolean => {
    while (offset < size) {
      const written = offer()
      if (written === -ProcessErrno.AGAIN && !deadline.uncertain) return false
      if (!numberIsInteger(written) || written <= 0 || written > size - offset)
        fail(written < 0 ? -written : ProcessErrno.IO, `diagnostic write failed (${written})`)
      offset += written
      deadline.progress()
    }
    return true
  }
  if (step()) return
  return (async () => {
    do {
      await new PromiseConstructor<void>((resolve) => scheduleTimeout(resolve, 1))
    } while (!step())
  })()
}
