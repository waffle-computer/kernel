/**
 * The file systems beside the root. The kernel's tables say what is mounted, and only the page changes that. This class knows
 * what the tables don't: the name that a caller has for each, and its kind.
 *
 * As `mount` of Linux does, it follows links, but not one that a program can have made: that could cover what belongs to the
 * system.
 */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { FileType, newStat, ROOT_INO, Errno as StoreErrno } from "../../../tables/files.ts"
import { FIRST_VOLUME, MountField, MountState, PAGE } from "../../../tables/store.ts"
import { LockTaken } from "../../../tables/lock.ts"
import { type MountOptions, mountRow, volumesOf } from "../../../tables/mounts.ts"
import { Volumes } from "../../../core.ts"
import type { Root, Unmounted } from "../../../core/mounts-in-rust.ts"
import { DEVICE_PAGES, devices } from "../../../late/system-image.ts"
import {
  type FolderOrder,
  type MemoryOrder,
  MountKind,
  type MountOrder,
  SYSTEM_PLACES,
  type SystemKind,
  type SystemOrder,
} from "../../api/mounts/options.ts"
import { NotBuiltYet } from "../../api/not-built.ts"
import type { HostFolders } from "../../api/page.ts"
import type { PageFiles } from "../../page-files.ts"
import type { MountInfo, MountType } from "../../types/mounts.ts"
import { fromStore } from "../files/paths.ts"
import { ROOT } from "../files/rights.ts"
import { failure, must, type Steps } from "../files/steps.ts"
import { Ways } from "../files/ways.ts"
import { End, Links, Walk } from "../rooted/walk.ts"

interface Mounted {
  readonly id: string
  readonly type: MountType
  readonly readOnly?: boolean
  readonly volume: number
  /** The row of its root. */
  readonly root: number
  /** Where it was when somebody looked last. A directory above it can get another name. */
  place: string
}
const TOP = "/"

export class Mounts {
  private readonly all: Mounted[] = []
  private readonly files: PageFiles
  private readonly ways: Ways
  private lastId = 0
  /** The change that runs. Each looks at what the one before it has left. */
  private running: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly steps: Steps,
    private readonly folders?: HostFolders,
  ) {
    const { files } = steps
    this.files = files
    this.ways = new Ways(files, steps)
    const type = files.isDurable ? MountKind.Saved : MountKind.Memory
    this.enter({ type, volume: FIRST_VOLUME, root: ROOT_INO, place: TOP })
  }

  list(): MountInfo[] {
    return this.all.map((mounted) => this.infoOf(mounted))
  }
  /** Those that were mounted before the page looked count too. */
  mount(order: MountOrder): Promise<MountInfo> {
    return this.inTurn(async () => this.infoOf(await this.add(order)))
  }
  unmount(id: string, isDetached: boolean): Promise<void> {
    return this.inTurn(async () => {
      const mounted = this.all.find((each) => each.id === id)
      if (!mounted) throw new VfsErrnoError(Errno.ENOENT, "Unknown mount id")
      await this.remove(mounted, isDetached)
    })
  }
  /** What the system has mounted there itself, if it has. */
  async adopt(type: SystemKind): Promise<boolean> {
    const place = SYSTEM_PLACES[type]
    const found = await this.rootAt(place)
    if (!found) return false
    const { volume, row: root } = found
    if (!this.isRoot(volume, root)) return false
    this.enter({ type, volume, root, place })
    return true
  }
  /** What is there, also behind a link. */
  private async rootAt(place: string): Promise<Root | undefined> {
    const { files, steps } = this
    const { inRust } = files
    const stat = newStat()
    const found = inRust
      ? await inRust.mounts.rootAt(steps, place)
      : await steps.attempt(() => files.stat(ROOT_INO, place, true, stat))
    if (typeof found !== "number") return found
    if (found < 0 && found !== -StoreErrno.NOENT) throw failure(-found, place)
    return found < 0 ? undefined : stat
  }
  /** Takes away what `adopt` has found. */
  async removeAdopted(type: SystemKind): Promise<void> {
    const mounted = this.all.find((each) => each.type === type)
    if (mounted) await this.remove(mounted, false)
  }
  /** No more calls from here on. Settled once those that run are over. */
  end(): Promise<void> {
    return this.steps.end()
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    return this.steps.admit(() => {
      const mine = this.running.then(work)
      this.running = mine.catch(() => {})
      return mine
    })
  }
  private enter(mounted: Omit<Mounted, "id">): Mounted {
    const entry: Mounted = { ...mounted, id: `mnt-${this.lastId++}` }
    this.all.push(entry)
    return entry
  }
  private infoOf(mounted: Mounted): MountInfo {
    const { id, type, volume, readOnly = false } = mounted
    const at = Uint8Array.from(this.placeOf(mounted), (char) => char.charCodeAt(0))
    return { id, at, type, readOnly, volume: String(volume) }
  }
  private placeOf(mounted: Mounted): string {
    try {
      const { files } = this
      const { root } = mounted
      const place = files.inRust ? files.inRust.mounts.pathOf(root) : files.pathOf(root)
      if (typeof place === "string") mounted.place = place
    } catch (error) {
      // Somebody changes names all the time. The page may not wait for them here.
      if (!(error instanceof LockTaken)) throw error
    }
    return mounted.place
  }
  /** Whether this directory is what is mounted in a volume. */
  private isRoot(volume: number, root: number): boolean {
    const { w } = this.files
    const row = mountRow(volume)
    return (
      volume !== FIRST_VOLUME &&
      w[row + MountField.STATE] === MountState.MOUNTED &&
      w[row + MountField.ROOT] === root
    )
  }

  private async add(order: MountOrder): Promise<Mounted> {
    const { files, steps, ways } = this
    const { type } = order
    if (order.type === MountKind.Host) return this.addFolder(order)
    if (order.isMade) await ways.makeDirs(fromStore(order.place))
    const { place, volume } = await this.mountAt(order.place, this.optionsOf(order))
    const root = files.w[mountRow(volume) + MountField.ROOT]!
    const mounted = { type, volume, root, place }
    if (type !== MountKind.Devices) return this.enter(mounted)
    try {
      if (files.inRust) await steps.made(files.inRust.image.devices(steps))
      else for (const [name, work] of devices(files)) await steps.step(name, work)
    } catch (error) {
      // Nobody wants a part of them. When it can't be taken back either, it is in the list, so that the caller can do that later.
      await this.remove(this.enter(mounted), false).catch(() => {})
      throw error
    }
    return this.enter(mounted)
  }
  private async addFolder(order: FolderOrder): Promise<Mounted> {
    const { files, folders, ways } = this
    if (!folders)
      throw new VfsErrnoError(Errno.ENOTSUP, "A page cannot mount a directory of the computer")
    folders.open(order)
    try {
      if (order.isMade) await ways.makeDirs(fromStore(order.place))
      const { place, volume } = await this.mountAt(order.place, { outside: true })
      const root = files.w[mountRow(volume) + MountField.ROOT]!
      return this.enter({ type: order.type, readOnly: order.readOnly, volume, root, place })
    } catch (error) {
      await folders.close()
      throw error
    }
  }
  private optionsOf(order: MemoryOrder | SystemOrder): MountOptions {
    if (order.type !== MountKind.Memory)
      return order.type === MountKind.Processes ? { computed: true } : { pages: DEVICE_PAGES }
    const { mode, maxBytes = Infinity } = order
    // A page that is begun counts as a whole one.
    const pages = Math.ceil(maxBytes / PAGE)
    return { mode, pages: Math.min(pages, this.room) }
  }
  /** What all of them may have together. The row of the first one says it. */
  private get room(): number {
    return this.files.w[mountRow(FIRST_VOLUME) + MountField.LIMIT]!
  }
  /** Looks where the path leads and mounts in one hold of the lock, so nobody can put a link there in between. */
  private async mountAt(
    name: string,
    options: MountOptions,
  ): Promise<Pick<Mounted, "place" | "volume">> {
    const { files, steps } = this
    // It needs the lock for longer, and would give it back in the middle of the next step.
    await this.freeEnded()
    if (files.inRust) {
      const mounted = await files.inRust.mounts.mount(steps, name, { pages: this.room, ...options })
      if ("errno" in mounted) throw failure(-mounted.errno, name)
      return mounted
    }
    const volumes = new Volumes(files)
    const walk = new Walk(files)
    let place = name
    const look = (): number => {
      const start = { row: ROOT_INO, ino: 0, links: Links.FOLLOWED, user: ROOT }
      const user = walk.to(start, name, End.FILE)
      if (user < 0) return user
      if (!walk.isThere) return -StoreErrno.NOENT
      if (walk.found.type !== FileType.DIR) return -StoreErrno.NOTDIR
      if (user !== ROOT) return -StoreErrno.ACCES
      const own = files.pathOf(walk.found.row)
      if (typeof own === "number") return own
      place = own
      return user
    }
    const volume = must(await steps.inOneHold(look, () => volumes.mount(place, options)), name)
    return { place, volume }
  }

  private async remove(mounted: Mounted, isDetached: boolean): Promise<void> {
    if (mounted.volume === FIRST_VOLUME) throw failure(StoreErrno.BUSY, TOP)
    await this.freeEnded()
    const { place = mounted.place, errno } = await this.takeAway(mounted)
    if (isDetached && errno === -StoreErrno.BUSY)
      throw new NotBuiltYet("mounts.unmount with detach, of a mount in use,")
    must(errno, place)
    this.all.splice(this.all.indexOf(mounted), 1)
    if (mounted.type === MountKind.Host) await this.folders!.close()
    await this.freeEnded()
  }
  private async takeAway({ root, volume }: Mounted): Promise<Unmounted> {
    const { files, steps } = this
    if (files.inRust) return files.inRust.mounts.unmount(steps, root)
    const volumes = new Volumes(files)
    let place: string | undefined
    // A try before this one can have done it, and then found the lock taken while it freed the files.
    let isThere = true
    const look = (): number => {
      isThere = this.isRoot(volume, root)
      if (!isThere) return -StoreErrno.INVAL
      const now = files.pathOf(root)
      if (typeof now === "number") return now
      place = now
      return ROOT
    }
    const errno = await steps.inOneHold(look, () => volumes.unmount(place!))
    return { place, errno: isThere ? errno : 0 }
  }
  /**
   * Frees the files of those that are not mounted any more. When the lock is taken, the next try goes on where this one was.
   */
  private async freeEnded(): Promise<void> {
    const { files, steps } = this
    const { w } = files
    const isLeft = (): boolean =>
      volumesOf(w).some((volume) => w[mountRow(volume) + MountField.STATE] === MountState.ENDING)
    // Every call does that first, and this one does nothing else: the root cannot be taken away.
    if (!isLeft()) return
    if (files.inRust) return files.inRust.mounts.free(steps)
    const volumes = new Volumes(files)
    await steps.attempt(() => volumes.unmount(TOP))
  }
}
