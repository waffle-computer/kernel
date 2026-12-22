import type { RootAdmission } from "./opfs-layout.js"
import { isSameOpfsRoot, requireOpfsRoot } from "./storage-availability.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"

/** How long a Worker's first Web Lock waits for the root: a browser may not answer, as mid-clear. */
const LOOKUP_CAP_MS = 1_000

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
   * Settles once the Worker may request its first lock: with the root found, it is never newer than
   * the locks. A lookup that fails or takes too long holds no Worker back that may need no storage.
   * Then a clear between the first lock and the lookup that finds the root goes unnoticed.
   */
  async beforeLocks(): Promise<void> {
    const cap = Promise.withResolvers<void>()
    const timer = setTimeout(cap.resolve, LOOKUP_CAP_MS)
    const looked = this.noted().then(
      () => {},
      () => {},
    )
    await Promise.race([looked, cap.promise])
    clearTimeout(timer)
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
}

/** Refuses every root but `noted` with `VfsOwnerLostError`, before anything is looked up in it. */
export function admitOnly(noted: FileSystemDirectoryHandle): RootAdmission {
  return async (root) => {
    if (await isSameOpfsRoot(noted, root)) return
    throw new VfsOwnerLostError("The site's data was cleared before the workspace could open")
  }
}
