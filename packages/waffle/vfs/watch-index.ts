import type { InodeId } from "./types.js"

/** The parts of a watch that decide which changes can reach it. */
export interface IndexedWatch {
  readonly rootInode: InodeId
  /** Follows `rootInode` itself instead of the entries below it. */
  readonly inodeTarget: boolean
  readonly recursive: boolean
}

/**
 * One volume's open watches, filed under the node each hangs off, so a change visits only those it
 * can reach: an identity watch under its inode, a folder watch under its folder. A recursive watch
 * can cover any folder, so every change visits all of those.
 */
export class WatchIndex<T extends IndexedWatch> {
  /** In opening order. */
  readonly all: ReadonlySet<T>
  private readonly open = new Set<T>()
  private readonly recursive = new Set<T>()
  private readonly byFolder = new Map<InodeId, Set<T>>()
  private readonly byIdentity = new Map<InodeId, Set<T>>()
  private pathWatchCount = 0

  constructor() {
    this.all = this.open
  }

  /** Watches that report paths, recursive or not; identity watches report none. */
  get pathWatches(): number {
    return this.pathWatchCount
  }

  add(watch: T): void {
    this.open.add(watch)
    if (!watch.inodeTarget) this.pathWatchCount++
    if (isRecursive(watch)) {
      this.recursive.add(watch)
      return
    }
    const filed = this.filing(watch)
    const beside = filed.get(watch.rootInode)
    if (beside) beside.add(watch)
    else filed.set(watch.rootInode, new Set([watch]))
  }

  delete(watch: T): void {
    if (!this.open.delete(watch)) return
    if (!watch.inodeTarget) this.pathWatchCount--
    if (isRecursive(watch)) {
      this.recursive.delete(watch)
      return
    }
    const filed = this.filing(watch)
    const beside = filed.get(watch.rootInode)
    beside?.delete(watch)
    if (beside?.size === 0) filed.delete(watch.rootInode)
  }

  /** The watches a change to `inodes`, with entries in `folders`, can reach. Each is listed once. */
  reachedBy(inodes: ReadonlySet<InodeId>, folders: ReadonlySet<InodeId>): T[] {
    const reached = Array.from(this.recursive)
    collect(reached, this.byFolder, folders)
    collect(reached, this.byIdentity, inodes)
    return reached
  }

  /** The watches a change to `inodes` can reach when nobody knows which folders hold them. */
  reachedAnywhere(inodes: ReadonlySet<InodeId>): T[] {
    return Array.from(this.open).filter(
      (watch) => !watch.inodeTarget || inodes.has(watch.rootInode),
    )
  }

  private filing(watch: T): Map<InodeId, Set<T>> {
    return watch.inodeTarget ? this.byIdentity : this.byFolder
  }
}

/** An identity watch has nothing below it to recurse into. */
function isRecursive(watch: IndexedWatch): boolean {
  return watch.recursive && !watch.inodeTarget
}

function collect<T>(
  into: T[],
  filed: ReadonlyMap<InodeId, ReadonlySet<T>>,
  inodes: ReadonlySet<InodeId>,
): void {
  for (const inode of inodes) {
    for (const watch of filed.get(inode) ?? []) into.push(watch)
  }
}
