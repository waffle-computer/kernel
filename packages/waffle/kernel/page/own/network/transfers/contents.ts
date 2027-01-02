/**
 * Contents that a file still lacks. The kernel asks the page for them only when a program opens the file by its path. Whoever gets a
 * descriptor never does that, so they are brought before a service has an ID for the file, and before it reads one that has arrived.
 */
import { Errno, isVfsErrnoError, VfsErrnoError } from "../../../../../vfs/errno.ts"
import type { Stat as StoreStat } from "../../../../tables/files.ts"
import { NONE } from "../../../../tables/layout.ts"
import { unlessAborted } from "../../../../late/aborts.ts"
import type { SystemImage } from "../../../../late/system-image.ts"
import { must } from "../../files/steps.ts"
import { bringLate, type Bringing } from "../../late/elsewhere.ts"

export interface ContentsWorld extends Bringing {
  /** The installed programs. The page has their bytes already. */
  readonly image: SystemImage
}
const NAME = "a file of a listener"

/**
 * Puts them into the store. Afterwards the file has them or awaits others, so whoever wants them looks again. Fails when neither is
 * so. It ends at once with the signal's reason, also during a download.
 */
export async function bringContents(
  world: ContentsWorld,
  stat: StoreStat,
  signal: AbortSignal,
): Promise<void> {
  const { files, image } = world
  const { row, source } = stat
  const program = image.find(source)
  try {
    if (program === NONE) return await bringLate(world, stat, NAME, signal)
    const fill = files.patient(() => files.fillContents(row, source, image.bytesOf(program)))
    must(await unlessAborted(fill, signal), NAME)
  } catch (error) {
    throw errorOf(error, signal)
  }
}
/** A service knows only an errno. Whatever else has failed is a file that can't be read. */
function errorOf(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason
  if (isVfsErrnoError(error)) return error
  return new VfsErrnoError(Errno.EIO, "The file's contents can't be brought", { cause: error })
}
