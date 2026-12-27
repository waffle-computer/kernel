/**
 * Takes a directory away with all that is in it. No link is followed, neither in the path nor in the tree. What is below is
 * found from the open directory that it is in, so it does not matter where somebody moves that meanwhile, as with `rm -rf`.
 */
import {
  FileType,
  MountField,
  mountRow,
  OpenFlag,
  type PageFilesInRust,
  StoreErrno,
  volumesOf,
} from "../../../core.ts"
import type { PageFiles } from "../../page-files.ts"
import { failure, must, type Steps } from "../files/steps.ts"
import { byName, type Folder, isDirectory, stale } from "./folder.ts"
import { type Listed, Listing } from "./reading.ts"
import { End, Links } from "./walk.ts"
import { type PlaceWalker, placeWalkerOf } from "./walker.ts"

/** Somebody who fills a directory all the time cannot keep the page busy forever. */
const TRIES = 5
/** So many names are read in one hold of the lock. */
const MOST_AT_ONCE = 256
const DIRECTORY = OpenFlag.READ | OpenFlag.DIRECTORY | OpenFlag.NOFOLLOW

/** A directory that is not empty yet, by its name. Each call is one hold. */
interface Doomed {
  readonly name: string
  readonly user: number
  open(): Promise<number>
  remove(): Promise<number>
}

/** 1 when another volume begins in the directory that was found or below it, and otherwise 0. Below that it can't be said. */
function hasMounts(files: PageFiles, walk: PlaceWalker): number {
  const path = walk.place()
  if (typeof path === "number") return path
  const roots = volumesOf(files.w).map((volume) => files.w[mountRow(volume) + MountField.ROOT]!)
  if (files.inRust) return files.inRust.mounts.areIn(path, roots)
  const above = path === "/" ? path : `${path}/`
  const places = roots.map((root) => files.pathOf(root))
  return Number(places.some((place) => typeof place === "string" && place.startsWith(above)))
}

export class Removal {
  private readonly files: PageFiles
  private readonly steps: Steps
  private readonly walk: PlaceWalker
  /** The number of the directory that is being emptied. */
  private ino: number | undefined

  constructor(
    private readonly folder: Folder,
    private readonly path: string,
  ) {
    this.files = folder.files
    this.steps = folder.steps
    this.walk = placeWalkerOf(folder.files)
  }

  /** False when nothing has that name. */
  async run(): Promise<boolean> {
    const { files, path, steps, walk } = this
    const look = (): number => this.look()
    const remove = (): Promise<number> =>
      steps.lookAndChange(
        look,
        () => this.removeNow(),
        (rust) => this.removeInRust(rust),
      )
    const open = (): Promise<number> =>
      steps.lookAndChange(
        look,
        () => files.open(walk.directory, walk.name, DIRECTORY, 0),
        (rust) => walk.again((name, asked) => rust.open(name, DIRECTORY, 0, byName(asked))),
      )
    const errno = await remove()
    if (errno === -StoreErrno.NOENT) return false
    if (errno !== -StoreErrno.NOTEMPTY) return must(errno, path) === 0
    this.ino = walk.found.ino
    await this.removeAll({ name: path, user: walk.user, open, remove })
    return true
  }
  /** For the first half of a hold: whether the name can go away. */
  private look(): number {
    const { files, folder, ino, path, walk } = this
    const user = folder.reach(walk, path, End.NAME, Links.NONE)
    if (user < 0) return user
    if (walk.name === "") return -StoreErrno.INVAL
    if (!walk.isThere) return -StoreErrno.NOENT
    if (ino !== undefined && walk.found.ino !== ino) throw stale("The directory was replaced")
    if (!isDirectory(walk)) return walk.hasSlash ? -StoreErrno.NOTDIR : user
    // That has to be known before the first file in it goes away.
    const isBusy = hasMounts(files, walk)
    if (isBusy < 0) return isBusy
    return isBusy ? -StoreErrno.BUSY : user
  }
  private removeNow(): number {
    const { files, walk } = this
    const { directory, name } = walk
    return isDirectory(walk) ? files.rmdir(directory, name) : files.unlink(directory, name)
  }

  private removeInRust(rust: PageFilesInRust): number | undefined {
    const { walk } = this
    return walk.again((path, asked) => {
      const beside = byName(asked)
      return isDirectory(walk) ? rust.rmdir(path, beside) : rust.unlink(path, beside)
    })
  }

  private async removeAll({ name, user, open, remove }: Doomed): Promise<void> {
    for (let tries = 0; tries < TRIES; tries++) {
      const handle = await open()
      if (handle === -StoreErrno.NOENT) return
      await this.steps.using(must(handle, name), name, () => this.empty(handle, user))
      const errno = await remove()
      if (errno === 0 || errno === -StoreErrno.NOENT) return
      // Somebody can have put something into it since it was emptied.
      if (errno !== -StoreErrno.NOTEMPTY) throw failure(-errno, name)
    }
    throw failure(StoreErrno.NOTEMPTY, name)
  }
  private async empty(handle: number, user: number): Promise<void> {
    const row = this.files.inoOf(handle)
    const listing = new Listing(this.steps, handle, ".")
    for (;;) {
      const children = await listing.next(MOST_AT_ONCE)
      if (children.length === 0) return
      for (const child of children) await this.removeChild(row, child, user)
    }
  }
  private async removeChild(from: number, { name, type }: Listed, user: number): Promise<void> {
    const { files, steps } = this
    const remove = (): Promise<number> =>
      steps.attempt(
        () => files.rmdir(from, name),
        user,
        (rust, acts) => rust.rmdir(name, { acts, from }),
      )
    const open = (): Promise<number> =>
      steps.attempt(
        () => files.open(from, name, DIRECTORY, 0),
        user,
        (rust, acts) => rust.open(name, DIRECTORY, 0, { acts, from }),
      )
    const unlink = (): Promise<number> =>
      steps.attempt(
        () => files.unlink(from, name),
        user,
        (rust, acts) => rust.unlink(name, { acts, from }),
      )
    const errno = await (type === FileType.DIR ? remove() : unlink())
    if (errno === 0 || errno === -StoreErrno.NOENT) return
    if (errno === -StoreErrno.NOTEMPTY) return this.removeAll({ name, user, open, remove })
    // Something else has the name by now. The next look at the directory finds it.
    if (errno === -StoreErrno.ISDIR || errno === -StoreErrno.NOTDIR) return
    throw failure(-errno, name)
  }
}
