import { Errno, isVfsErrnoError } from "../../../vfs/errno.js"

/** Why an operation failed, as its caller can tell. */
export interface Failure {
  /** A `VfsError` code, the name of an errno, or the error's own name. */
  readonly code: string
  readonly message: string
}

/** What an operation came to. A program answers with it, since an error is no plain data. */
export type Outcome<T> = { readonly value: T } | { readonly failure: Failure }

const ERRNO_NAMES = new Map<number, string>(
  Object.entries(Errno).map(([name, errno]) => [errno, name]),
)

function failureOf(error: unknown): Failure {
  if (error instanceof AggregateError) {
    const { code, message } = failureOf(error.errors[0])
    return { code, message: `${error.message}: ${message}` }
  }
  if (!(error instanceof Error)) return { code: "unknown", message: String(error) }
  const { message, name } = error
  // Damage has an errno too, but its own code says more.
  if ("code" in error && typeof error.code === "string") return { code: error.code, message }
  if (isVfsErrnoError(error)) return { code: ERRNO_NAMES.get(error.errno) ?? name, message }
  return { code: name, message }
}

export async function outcomeOf<T>(work: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { value: await work() }
  } catch (error) {
    return { failure: failureOf(error) }
  }
}

/** An outcome that tells success from a client that died. */
export function done(outcome: Outcome<void>): Outcome<true> {
  return "value" in outcome ? { value: true } : outcome
}
