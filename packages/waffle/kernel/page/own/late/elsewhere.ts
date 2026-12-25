/** Files whose contents are not in the store, as the page's own calls find them. */
import { OPFS_VFS, VfsError, VfsErrorCode } from "../../../../vfs/runtime-error.ts"
import { FileType, NONE, type StoreStat } from "../../../core.ts"
import type { SystemImage } from "../../../late/system-image.ts"
import type { Supplies } from "../supplies.ts"

const MEMORY_VFS = "waffle-vfs-memory"

export interface Sources {
  readonly image: SystemImage
  readonly supplies: Supplies
}
/** Whether they wait for `fillPending`. All others the page can get by itself. */
export const isPending = (
  { image, supplies }: Sources,
  { type, aux, source }: Pick<StoreStat, "type" | "aux" | "source">,
): boolean =>
  type === FileType.FILE &&
  aux !== 0 &&
  image.find(source) === NONE &&
  supplies.bringOf(source) === undefined

/** The page never waits for them, because whoever brings them may be the one who asks. */
export const contentPending = (isDurable: boolean): VfsError =>
  new VfsError(
    VfsErrorCode.ContentPending,
    isDurable ? OPFS_VFS : MEMORY_VFS,
    "File content is pending",
  )
