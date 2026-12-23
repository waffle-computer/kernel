import { InodeField as I } from "../src/shared/layout.ts"
import { MORE, type SharedStore } from "../src/shared/shared-store.ts"
import { FileType } from "../src/store.ts"

/** The steps of a change that `Files` in `lab/combined` makes such files with. */
interface Steps {
  begin(): void
  end(): number
  abort(errno: number): number
  pauseStep(): number
  handleInode(handle: number): number
  inode(ino: number): number
  openInode(row: number): void
  shorten(ino: number, size: number): number
  putSource(ino: number, hash: Int32Array): boolean
  dropSource(ino: number): void
  setFloat(at: number, value: number): void
  dirtyInode(ino: number): void
  withRoom(ino: number, change: () => number): number
}
/**
 * Say that the contents of a file are not in the store, what they are, and how long, as `imageFile` does. Without a
 * `hash`, that all of them are there now, as the last step of `fillContents` does.
 */
export function setSource(store: SharedStore, handle: number, hash: Int32Array | undefined, size: number): number {
  const steps = store as unknown as Steps
  const ino = steps.handleInode(handle)
  const r = steps.inode(ino)
  if (store.w[r + I.MODE]! >>> 16 !== FileType.FILE) throw new Error("not a file")
  return steps.withRoom(ino, () => {
    steps.begin()
    // Some of the contents before may have come already. `cut` would give back the slot that `putSource` fills in the same change.
    const errno = hash === undefined ? 0 : steps.shorten(ino, 0)
    if (errno === MORE) return steps.pauseStep()
    if (errno < 0) return steps.abort(errno)
    steps.openInode(r)
    if (hash === undefined) steps.dropSource(ino)
    else if (!steps.putSource(ino, hash)) throw new Error("the table of names is full")
    steps.setFloat(r + I.SIZE, size)
    steps.dirtyInode(ino)
    return steps.end()
  })
}
