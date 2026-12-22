import { DISKFS_OPFS_ROOT } from "../../vfs/diskfs/opfs-layout.js"
import type { FakeBrowserStorage } from "./fake-browser-storage.js"
import type { FakeOpfsDirectory } from "../../../../tools/waffle-sim/origin/opfs.ts"

/** The directory at `path` under the fake OPFS root, made if missing, through current handles. */
export async function fakeDirectory(
  storage: FakeBrowserStorage,
  path: readonly string[],
): Promise<FakeOpfsDirectory> {
  let dir = storage.opfs
  for (const name of path) dir = await dir.getDirectoryHandle(name, { create: true })
  return dir
}

/** The volume directory `dir`, made if missing, through handles from before any clear. */
export function volumeDir(storage: FakeBrowserStorage, dir: string): Promise<FakeOpfsDirectory> {
  return fakeDirectory(storage, [DISKFS_OPFS_ROOT, dir])
}

/**
 * Hold `name` in `dir` with another page's sync handle, as a page that is closing does;
 * `cleanup` closes it.
 */
export async function holdFile(
  cleanup: (() => unknown)[],
  dir: FakeOpfsDirectory,
  name: string,
): Promise<void> {
  const handle = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle()
  cleanup.push(() => handle.close())
}

/** Clears site data under handles that stay open, as one engine does. */
export type ClearSite = (opfs: FakeOpfsDirectory) => void

export const CLEARS: readonly (readonly [engine: string, clear: ClearSite])[] = [
  ["Chromium", (opfs) => opfs.clearBucket()],
  ["WebKit", (opfs) => opfs.clearAndSever()],
]

/** Clear site data the first time an open meets contention, so the clear lands mid-wait. */
export function clearOnFirstContention(storage: FakeBrowserStorage, clear: ClearSite): void {
  storage.hooks.contentionError = () => {
    storage.hooks.contentionError = undefined
    clear(storage.opfs)
    return undefined
  }
}

/**
 * Clear site data once the first removal was refused, so the clear lands while that removal waits.
 * The result counts the removals attempted since the clear, or undefined before it.
 */
export function clearAfterFirstRemoval(
  storage: FakeBrowserStorage,
  clear: ClearSite,
): () => number | undefined {
  let since: number | undefined
  let scheduled = false
  storage.hooks.onRemoveEntry = () => {
    if (since !== undefined) since++
    if (scheduled) return
    scheduled = true
    setTimeout(() => {
      since = 0
      clear(storage.opfs)
    }, 0)
  }
  return () => since
}

/** Break the origin as another page does: one create through a handle from before a clear. */
export async function breakOrigin(storage: FakeBrowserStorage): Promise<void> {
  const stale = await volumeDir(storage, "other-page")
  storage.opfs.clearBucket()
  await stale.getFileHandle("probe", { create: true }).catch((error: unknown) => {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error
  })
  if (!storage.opfs.originBroken) throw new Error("The stale create left the origin working")
}
