/**
 * Putting volumes into the tree and taking them out. All volumes share the store's tables. A mounted one is found through
 * the name of the directory that it hides, so a lookup never asks whether something is mounted.
 */
import { COMPUTED, DentryField as D, FIRST_VOLUME, HandleField as H, Head, InodeField as I, MAX_VOLUMES, ModeFlag, MountField as M, MountState } from "../files/src/shared/layout.ts"
import { OUTSIDE } from "../files/src/shared/lookup.ts"
import { mountRow, volumesOf } from "../files/src/shared/mounts.ts"
import type { SharedStore } from "../files/src/shared/shared-store.ts"
import { Errno, FileType, ROOT_INO } from "../files/src/store.ts"

export interface MountOptions {
  /** Pages of 4 KiB that it may fill. Usually as many as all volumes in memory may have together. */
  readonly pages?: number
  /** Its pages don't count for what all of them may have. Only for the system's own files, see `SYSTEM_PAGES`. */
  readonly hasOwnRoom?: boolean
  readonly mode?: number
  /** Names in it are computed: `/proc`. */
  readonly computed?: boolean
  /** Files in it are not in the store: a path that leads there gets the answer `OUTSIDE`. */
  readonly outside?: boolean
}
const DIRECTORY_MODE = 0o755
/** Only one volume can be computed, and nothing can be mounted in it. */
const NOT_POSSIBLE = -Errno.NOTSUP
/** `EINVAL`: nothing is mounted there. */
const NOT_MOUNTED = -Errno.INVAL

/** Members of the store that are private to it. */
interface Inside {
  begin(): void
  abort(errno: number): number
  end(): number
  set(address: number, value: number): void
  openNames(): void
  openMoved(): void
  openInode(record: number): void
  inode(ino: number): number
  takeTime(): void
  newInode(type: number, mode: number, volume: number): number
  detach(dentry: number): void
  unlinked(parent: number, ino: number): void
  endAndDrop(ino: number): number
}

/** What the core in Rust does of this. Each call answers `undefined` when it has to be done here. */
export interface VolumeCore {
  /** `hasOwnRoom` as in `MountOptions`. */
  mount(path: string, mode: number, pages: number, hasOwnRoom?: boolean): number | undefined
  unmount(path: string): number | undefined
  sweep(): number | undefined
}
export class Volumes {
  private readonly inside: Inside
  constructor(private readonly store: SharedStore, private readonly core?: VolumeCore) {
    this.inside = store as unknown as Inside
  }

  /** Mount a new, empty volume on a directory. Its number, or -errno. */
  mount(path: string, { pages, hasOwnRoom = false, mode = DIRECTORY_MODE, computed = false, outside = false }: MountOptions = {}): number {
    this.sweep()
    const limit = computed || outside ? 0 : (pages ?? this.store.w[mountRow(FIRST_VOLUME) + M.LIMIT]!)
    const all = mode | (computed ? ModeFlag.NAMES_COMPUTED : 0) | (outside ? ModeFlag.OUTSIDE : 0)
    const here = (): number => this.mountStep(path, all, limit, hasOwnRoom)
    return this.core?.mount(path, all, limit, hasOwnRoom) ?? this.store.withRoom(0, here, undefined)
  }
  private mountStep(path: string, mode: number, limit: number, hasOwnRoom: boolean): number {
    const { inside, store } = this
    const { w } = store
    inside.begin()
    const covered = this.directory(path)
    if (covered < 0) return inside.abort(covered)
    // On top of another mount, or of everything, nobody needs one.
    if (covered === ROOT_INO || this.isMounted(covered)) return inside.abort(-Errno.BUSY)
    const volume = this.freeRow()
    if (volume === 0) return inside.abort(-Errno.NOSPC)
    if ((mode & ModeFlag.NAMES_COMPUTED) !== 0 && this.computedVolume() !== FIRST_VOLUME) return inside.abort(NOT_POSSIBLE)
    const above = w[inside.inode(covered) + I.PARENT]!
    const name = this.nameOf(above, covered)
    inside.takeTime()
    // Whoever has the directory has what hides it.
    store.actFor(w[inside.inode(covered) + I.UID]!, w[inside.inode(covered) + I.GID]!)
    const root = inside.newInode(FileType.DIR, mode, volume)
    if (root === 0) return inside.abort(-Errno.NOSPC)
    inside.set(inside.inode(root) + I.PARENT, above)
    this.hold(root, 1)
    const row = mountRow(volume)
    inside.set(row + M.ROOT, root)
    inside.set(row + M.COVERED, covered)
    inside.set(row + M.NAME, name)
    inside.set(row + M.PAGES, 0)
    inside.set(row + M.LIMIT, limit)
    inside.set(row + M.OWN_ROOM, hasOwnRoom ? 1 : 0)
    inside.set(row + M.STATE, MountState.MOUNTED)
    this.lead(name, root)
    return inside.end() || volume
  }

  /** Take a volume away, with all that is in it. `EBUSY` while anybody uses it. */
  unmount(path: string): number {
    this.sweep()
    const errno = this.core?.unmount(path) ?? this.store.withRoom(0, () => this.unmountStep(path), undefined)
    this.sweep()
    return errno
  }
  private unmountStep(path: string): number {
    const { inside, store } = this
    inside.begin()
    const root = this.directory(path)
    if (root < 0) return inside.abort(root)
    if (!this.isMounted(root)) return inside.abort(NOT_MOUNTED)
    const volume = store.volumeOf(root)
    if (this.isBusy(volume)) return inside.abort(-Errno.BUSY)
    const row = mountRow(volume)
    this.lead(store.w[row + M.NAME]!, store.w[row + M.COVERED]!)
    inside.set(row + M.STATE, MountState.ENDING)
    this.hold(root, -1)
    return inside.end()
  }
  /** A mounted directory counts as open. So no name above it leaves memory: the disk knows nothing of what is mounted. */
  private hold(root: number, change: number): void {
    const opens = this.inside.inode(root) + I.OPENS
    this.inside.set(opens, this.store.w[opens]! + change)
  }

  private directory(path: string): number {
    const { inside, store } = this
    const ino = store.find(ROOT_INO, path, true)
    if (ino === OUTSIDE) return this.outsideAt()
    if (ino < 0) return ino
    if (ino >= COMPUTED) return NOT_POSSIBLE
    return store.w[inside.inode(ino) + I.MODE]! >>> 16 === FileType.DIR ? ino : -Errno.NOTDIR
  }
  /** The directory itself is in the tables, and nothing can be mounted in it. */
  private outsideAt(): number {
    const { directory, rest } = this.store.paths.outside
    return /^\/*$/.test(rest) ? directory : NOT_POSSIBLE
  }
  private isMounted(root: number): boolean {
    const volume = this.store.volumeOf(root)
    return volume !== FIRST_VOLUME && this.store.w[mountRow(volume) + M.ROOT] === root
  }
  private freeRow(): number {
    const { w } = this.store
    for (let volume = FIRST_VOLUME + 1; volume < MAX_VOLUMES; volume++) if (w[mountRow(volume) + M.STATE] === MountState.FREE) return volume
    return 0
  }
  /** The one whose files are computed, or the first one when there is none. */
  private computedVolume(): number {
    const { w } = this.store
    const isComputed = (volume: number): boolean => (w[this.inside.inode(w[mountRow(volume) + M.ROOT]!) + I.MODE]! & ModeFlag.NAMES_COMPUTED) !== 0
    return volumesOf(w).find(isComputed) ?? FIRST_VOLUME
  }
  /** The name that `child` has in `parent`. */
  private nameOf(parent: number, child: number): number {
    const { w, at } = this.store
    let name = w[this.inside.inode(parent) + I.FIRST]!
    while (w[at.dentry + name * D.WORDS + D.CHILD] !== child) name = w[at.dentry + name * D.WORDS + D.NEXT]!
    return name
  }
  /** Let a name lead somewhere else. What anybody remembers about paths is wrong from here on. */
  private lead(name: number, ino: number): void {
    this.inside.openNames()
    this.inside.openMoved()
    this.inside.set(this.store.at.dentry + name * D.WORDS + D.CHILD, ino)
  }
  /** Something in it is open or somebody's directory, or another volume is mounted in it. */
  private isBusy(volume: number): boolean {
    const { store } = this
    const { w, at } = store
    const computed = this.computedVolume()
    for (let handle = 1; handle < w[Head.HANDLE_HIGH]!; handle++) {
      const ino = w[at.handle + handle * H.WORDS + H.INODE]!
      if (ino !== 0 && (ino >= COMPUTED ? computed : store.volumeOf(ino)) === volume) return true
    }
    return volumesOf(w).some((other) => store.volumeOf(w[at.dentry + w[mountRow(other) + M.NAME]! * D.WORDS + D.PARENT]!) === volume)
  }

  /** Free what nobody can reach any more, one name per change. One that was cut short goes on with the next mount. */
  private sweep(): void {
    if (this.core?.sweep() !== undefined) return
    for (const volume of volumesOf(this.store.w)) if (this.isEnding(volume)) this.empty(volume)
  }
  /** Several Workers may be at it, so everybody asks again inside each change. */
  private isEnding(volume: number): boolean {
    return this.store.w[mountRow(volume) + M.STATE] === MountState.ENDING
  }
  private empty(volume: number): void {
    while (this.dropNames(volume) > 0);
    this.dropRoot(volume)
    const { inside, store } = this
    // Files that somebody else had begun to free still count their pages for this volume.
    store.mayReap = true
    store.reap()
    inside.begin()
    if (!this.isEnding(volume)) return void inside.abort(0)
    inside.set(mountRow(volume) + M.LIMIT, 0)
    inside.set(mountRow(volume) + M.STATE, MountState.FREE)
    inside.end()
  }
  private dropRoot(volume: number): void {
    const { inside, store } = this
    inside.begin()
    const root = store.w[mountRow(volume) + M.ROOT]!
    // Somebody else may have been faster. Then the row is free, or has a file of another volume.
    const isThere = store.w[inside.inode(root) + I.MODE] !== 0 && store.volumeOf(root) === volume
    if (!this.isEnding(volume) || !isThere) return void inside.abort(0)
    inside.openInode(inside.inode(root))
    inside.set(inside.inode(root) + I.NLINK, 0)
    inside.endAndDrop(root)
  }
  /** The names of files and of empty directories. Answers how many those were. */
  private dropNames(volume: number): number {
    const { inside } = this
    let dropped = 0
    for (let name = 1; name < this.store.w[Head.DENTRY_HIGH]!; name++) {
      if (!this.canDrop(name, volume)) continue
      inside.begin()
      if (!this.isEnding(volume) || !this.canDrop(name, volume)) {
        inside.abort(0)
        continue
      }
      this.dropName(name)
      dropped++
    }
    return dropped
  }
  private canDrop(name: number, volume: number): boolean {
    const { inside, store } = this
    const { w, at } = store
    const r = at.dentry + name * D.WORDS
    const parent = w[r + D.PARENT]!
    if (parent === 0 || store.volumeOf(parent) !== volume) return false
    const child = inside.inode(w[r + D.CHILD]!)
    return w[child + I.MODE]! >>> 16 !== FileType.DIR || w[child + I.COUNT] === 0
  }
  /** Ends the change. */
  private dropName(name: number): void {
    const { inside, store } = this
    const r = store.at.dentry + name * D.WORDS
    const parent = store.w[r + D.PARENT]!
    const child = store.w[r + D.CHILD]!
    inside.openNames()
    inside.openMoved()
    inside.detach(name)
    inside.takeTime()
    inside.unlinked(parent, child)
    inside.endAndDrop(child)
  }
}
