import { isCurrentOpfsRoot, requireOpfsRoot } from "./storage-availability.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"

/**
 * The site's OPFS root from when this Worker first used Web Locks.
 *
 * Chromium gives pages opened after a clear of all the site's data new Web Locks and a new OPFS.
 * This Worker keeps the old locks but opens the new files, so a workspace lock it is granted then
 * keeps no page opened since from holding the same workspace. Other engines keep both, and the
 * roots match.
 */
export class LockRoot {
  private root: Promise<FileSystemDirectoryHandle> | undefined

  /** Ask for the root, once. A root newer than the locks would hide a clear, so call this first. */
  note(): void {
    if (this.root) return
    this.root = requireOpfsRoot()
    // `assertCurrent` reports a failure, to the mount that needs the root.
    this.root.catch(() => {})
  }

  /** With a workspace lock held: refuse it with `VfsOwnerLostError` if it is from before a clear. */
  async assertCurrent(): Promise<void> {
    if (!this.root || (await isCurrentOpfsRoot(await this.root))) return
    throw new VfsOwnerLostError("The site's data was cleared before the workspace could open")
  }
}
