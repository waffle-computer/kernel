/**
 * Whether a workspace's files exist in the OPFS this page sees, for workspace presence. See ADR 013.
 */
import { DISKFS_OPFS_META, DISKFS_OPFS_ROOT } from "../diskfs/opfs-layout.js"
import { domErrorName } from "../diskfs/storage-availability.js"

/** What OPFS raises for a name that is not there, or not of the kind asked for. */
const MISSING: ReadonlySet<string | undefined> = new Set(["NotFoundError", "TypeMismatchError"])

/**
 * Whether `workspace`'s `meta` exists. The lookup resolves names only: it creates, opens and reads
 * nothing, which in Chromium is harmless even from a page that was open when the site's data was
 * cleared. A page from before such a clear sees the new storage, as pages opened since do. Any
 * failure but a missing name counts as stored, so the runtime's own start reports it.
 */
export async function workspaceStored(workspace: string): Promise<boolean> {
  try {
    const root = await navigator.storage.getDirectory()
    const disks = await root.getDirectoryHandle(DISKFS_OPFS_ROOT)
    const volume = await disks.getDirectoryHandle(workspace)
    await volume.getFileHandle(DISKFS_OPFS_META)
    return true
  } catch (error) {
    return !MISSING.has(domErrorName(error))
  }
}
