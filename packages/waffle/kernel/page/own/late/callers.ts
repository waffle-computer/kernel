/** Calling whoever brings files for a product: they can be told to stop, and what they throw is what a program gets. */
import * as programErrnos from "../../../../core/control/errno.ts"
import { Errno, isVfsErrnoError } from "../../../../vfs/errno.ts"
import { Errno as StoreErrno } from "../../../tables/files.ts"
import { CannotBring } from "../../../late/pending.ts"
import { unlessAborted } from "../../../late/aborts.ts"

/** A signal of its own that also stops with `outer`. `leave` ends that, because `outer` may live longer. */
function below(outer: AbortSignal, stop: AbortController): () => void {
  const follow = (): void => stop.abort(outer.reason)
  outer.addEventListener("abort", follow)
  if (outer.aborted) follow()
  return () => outer.removeEventListener("abort", follow)
}

/** The page has the numbers of Linux, and programs those of WASI. Both have the same names. */
const NUMBERS: Readonly<Partial<Record<string, number>>> = programErrnos
const FOR_PROGRAMS: ReadonlyMap<number, number> = new Map(
  Object.entries(Errno).map(([name, errno]) => [errno, NUMBERS[name] ?? StoreErrno.IO]),
)
/** What went wrong, for a program. An error that names no errno is a broken download. */
export function cannotBring(error: unknown): never {
  const errno = isVfsErrnoError(error) ? FOR_PROGRAMS.get(error.errno) : undefined
  throw new CannotBring(errno ?? StoreErrno.IO)
}

/**
 * One call. It ends as soon as `stop` or `outer` is aborted, also when `work` does not listen, and throws `CannotBring`. `work` is
 * not called when that was before.
 */
export async function calling(
  outer: AbortSignal,
  stop: AbortController,
  work: (signal: AbortSignal) => Promise<unknown>,
): Promise<void> {
  const leave = below(outer, stop)
  try {
    stop.signal.throwIfAborted()
    // What it throws at once counts too.
    await unlessAborted((async () => work(stop.signal))(), stop.signal)
  } catch (error) {
    cannotBring(error)
  } finally {
    leave()
  }
}
