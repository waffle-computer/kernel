/**
 * Takes a directory away with all that is in it. No link is followed, neither in the path nor in the tree. What is below is
 * found from the open directory that it is in, so it does not matter where somebody moves that meanwhile, as with `rm -rf`.
 */
import { FileType, OpenFlag, type PageFilesInRust, StoreErrno } from "../../../core.ts"
import type { PageFiles } from "../../page-files.ts"
import { failure, must, type Steps } from "../files/steps.ts"
import { byName, type Folder, isDirectory, stale } from "./folder.ts"
import { type Listed, Listing } from "./reading.ts"
import { End, Links } from "./walk.ts"
import { type Walker, walkerOf } from "./walker.ts"

/** Somebody who fills a directory all the time cannot keep the page busy forever. */
const TRIES = 5
const DIRECTORY = OpenFlag.READ | OpenFlag.DIRECTORY | OpenFlag.NOFOLLOW

/** A directory that is not empty yet, by its name. Each call is one hold. */
interface Doomed {
  readonly name: string
  readonly user: number
  open(): Promise<number>
  remove(): Promise<number>
}

export class Removal {
  private readonly files: PageFiles
  private readonly steps: Steps
  private readonly walk: Walker
  /** The number of the directory that is being emptied. */
  private ino: number | undefined

  constructor(
    private readonly folder: Folder,
    private readonly path: string,
  ) {
    this.files = folder.files
    this.steps = folder.steps
    this.walk = walkerOf(folder.files)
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
    return this.removeAll({ name: path, user: walk.user, open, remove })
  }
  /** For the first half of a hold: whether the name can go away. */
  private look(): number {
    const { folder, ino, path, walk } = this
    const user = folder.reach(walk, path, End.NAME, Links.NONE)
    if (user < 0) return user
    if (walk.name === "") return -StoreErrno.INVAL
    if (!walk.isThere) return -StoreErrno.NOENT
    if (ino !== undefined && walk.found.ino !== ino) throw stale("The directory was replaced")
    return walk.hasSlash && !isDirectory(walk) ? -StoreErrno.NOTDIR : user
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

  /** True only when it was removed here. False when nothing has the name in the end, because the directory can be somewhere else then. */
  private async removeAll({ name, user, open, remove }: Doomed): Promise<boolean> {
    for (let tries = 0; tries < TRIES; tries++) {
      const handle = await open()
      // It can be back by now.
      if (handle !== -StoreErrno.NOENT)
        await this.steps.using(must(handle, name), name, () => this.empty(handle, name, user))
      const errno = await remove()
      if (errno === 0) return true
      if (errno === -StoreErrno.NOENT) return false
      // Somebody can have put something into it since it was emptied.
      if (errno !== -StoreErrno.NOTEMPTY) throw failure(-errno, name)
    }
    throw failure(StoreErrno.NOTEMPTY, name)
  }
  /**
   * Removes the names that are there now, all read in one step. New ones come behind the last one, so whoever goes on reading may never
   * come to the end. Here they are for the next try.
   */
  private async empty(handle: number, name: string, user: number): Promise<void> {
    must(await this.steps.mayEmpty(handle), name)
    const row = this.files.inoOf(handle)
    const children = await new Listing(this.steps, handle, name).next(Infinity)
    for (const child of children) await this.removeChild(row, child, user)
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
    // Something else has the name by now. The next look at the directory finds it.
    if (errno === -StoreErrno.ISDIR || errno === -StoreErrno.NOTDIR) return
    if (errno !== -StoreErrno.NOTEMPTY) throw failure(-errno, name)
    await this.removeAll({ name, user, open, remove })
  }
}
