/** Asks the handler of `servePending` for the contents of a file. */
import { Errno as StoreErrno, newStat } from "../../../tables/files.ts"
import { CannotBring } from "../../../late/pending.ts"
import { hexOf } from "../../../late/source.ts"
import type { PendingHandler } from "../../types/pending.ts"
import type { PageFiles } from "../../page-files.ts"
import { inodeVersion } from "../rooted/versions.ts"
import { calling } from "./callers.ts"

/** `handle` keeps the file open meanwhile. The handler fills it, or throws. `closed` is aborted when nobody serves any more. */
export async function serve(
  files: PageFiles,
  handler: PendingHandler,
  handle: number,
  signal: AbortSignal,
  closed: AbortSignal,
): Promise<void> {
  const stat = newStat()
  const errno = await files.patient(() => files.fstat(handle, stat))
  if (errno < 0) throw new CannotBring(-errno)
  const { file, content } = inodeVersion(stat)
  const pending = {
    ino: BigInt(stat.ino),
    version: { file, content },
    size: BigInt(stat.size),
    sha256: hexOf(stat.source),
  }
  const stop = new AbortController()
  const end = (): void => stop.abort()
  closed.addEventListener("abort", end)
  try {
    if (closed.aborted) end()
    await calling(signal, stop, (own) => handler(pending, own))
  } catch (error) {
    // There is such a file, whatever the handler has not found.
    const isMissing = error instanceof CannotBring && error.errno === StoreErrno.NOENT
    throw isMissing ? new CannotBring(StoreErrno.IO) : error
  } finally {
    closed.removeEventListener("abort", end)
  }
}
