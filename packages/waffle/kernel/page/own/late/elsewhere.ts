/** Files whose contents are not in the store, as the page's own calls find them. */
import { OPFS_VFS, VfsError, VfsErrorCode } from "../../../../vfs/runtime-error.ts"
import { FileType, type Stat as StoreStat } from "../../../tables/files.ts"
import { NONE } from "../../../tables/layout.ts"
import type { SystemImage } from "../../../late/system-image.ts"
import type { Machine } from "../../api/page.ts"
import { mustHaveVolume } from "../../loss.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { must } from "../files/steps.ts"
import type { Supplies } from "../supplies.ts"

const MEMORY_VFS = "waffle-vfs-memory"

export interface Sources {
  readonly image: SystemImage
  readonly supplies: Supplies
}
/**
 * Whether only `fillPending` can bring its bytes, or nobody knows yet how many there will be. The page can still read the second kind:
 * it is an installed program without a receipt.
 */
export const isPending = (
  { image, supplies }: Sources,
  { type, aux, source }: Pick<StoreStat, "type" | "aux" | "source">,
): boolean =>
  type === FileType.FILE && aux !== 0 && image.find(source) === NONE && !supplies.hasSizeOf(source)

/** The page never waits for them, because whoever brings them may be the one who asks. */
export const contentPending = (isDurable: boolean): VfsError =>
  new VfsError(
    VfsErrorCode.ContentPending,
    isDurable ? OPFS_VFS : MEMORY_VFS,
    "File content is pending",
  )

/** What brings contents into the store. */
export interface Bringing extends Pick<Machine, "bring" | "files">, Pick<Sources, "supplies"> {
  /** Aborted when the runtime loses its volume. */
  readonly lost: AbortSignal
}
/**
 * Puts the contents of a file into the store. Afterwards the file has them or awaits others, as that of a program does once it is
 * loaded, so whoever wants them looks again. Fails when neither is so, and at once when the page can't get them by itself.
 */
export async function bringLate(
  { bring, files, supplies, lost }: Bringing,
  { row, source }: Pick<StoreStat, "row" | "source">,
  name: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!supplies.bringOf(source)) throw contentPending(files.isDurable)
  try {
    const work = unlessAborted(bring(row, source, signal ?? lost), signal)
    must(await unlessAborted(work, lost), name)
  } finally {
    // The store says only that its disk has failed.
    mustHaveVolume(files)
  }
}
