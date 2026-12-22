import type { RootAdmission } from "./opfs-layout.js"
import { isAnotherOpfsRoot, requireOpfsRoot } from "./storage-availability.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"

/**
 * The site's OPFS root from when this Worker first used Web Locks.
 *
 * Chromium gives pages opened after a clear of all the site's data new Web Locks and a new OPFS.
 * This Worker keeps the old locks but would open the new files, so a workspace lock it is granted
 * then keeps no page opened since from holding the same workspace. Only the root can tell.
 */
export class LockRoot {
  private lookup: Promise<FileSystemDirectoryHandle> | undefined

  /**
   * Look for the root before the Worker's first lock, and settle once it may request that lock. A
   * Worker that starts by mounting a disk waits for the answer, so its root is never newer than its
   * locks. Any other start waits for nothing, since a first lookup can take Firefox a second. Then,
   * and when the lookup fails, a clear between the first lock and the first answer goes unnoticed.
   */
  async beforeLocks(mountsDisk: boolean): Promise<void> {
    const looked = this.noted().then(
      () => {},
      () => {},
    )
    if (mountsDisk) await looked
  }

  /**
   * The root. One found is kept for good: a later one could be from after a clear. A lookup that
   * fails is dropped, and the next call asks again.
   */
  noted(): Promise<FileSystemDirectoryHandle> {
    if (this.lookup) return this.lookup
    const lookup = requireOpfsRoot()
    this.lookup = lookup
    lookup.catch(() => {
      this.lookup = undefined
    })
    return lookup
  }

  /** Refuses any root but the noted one, as `admitOnly` does. */
  readonly admit: RootAdmission = async (root) => admitOnly(await this.noted())(root)
}

/** Refuses a root known not to be `noted` with `VfsOwnerLostError`, before a lookup in it. */
export function admitOnly(noted: FileSystemDirectoryHandle): RootAdmission {
  return async (root) => {
    if (!(await isAnotherOpfsRoot(noted, root))) return
    throw new VfsOwnerLostError(
      "The site's data was cleared since this page first used its storage",
    )
  }
}
