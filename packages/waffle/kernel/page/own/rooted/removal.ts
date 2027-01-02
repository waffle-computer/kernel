/**
 * What goes from a folder: a file, a link, or a directory with all that is in it. No link is followed, neither in the path nor in the
 * tree. What is below the name is emptied as by `filesystem.remove()`.
 */
import type { PageFilesInRust } from "../../../core.ts"
import { Errno as StoreErrno } from "../../../tables/files.ts"
import { Emptying, TO_EMPTY } from "../files/emptying.ts"
import type { Steps } from "../files/steps.ts"
import type { EntryVersion } from "../../types/rooted.ts"
import { byName, type Folder, isDirectory, mustBe, stale } from "./folder.ts"
import { End, Links } from "./walk.ts"
import { WalkInRust } from "./walk-in-rust.ts"
import type { Walker } from "./walker.ts"

export class Removal {
  private readonly steps: Steps
  private readonly walk: Walker
  /** The number of the directory that is being emptied. */
  private ino: number | undefined

  constructor(
    private readonly folder: Folder,
    private readonly path: string,
    private readonly expected?: EntryVersion,
  ) {
    this.steps = folder.steps
    this.walk = new WalkInRust(folder.files.inRust)
  }

  /** False when nothing has that name. */
  run(): Promise<boolean> {
    const { path, steps, walk } = this
    const look = (): number => this.look()
    const remove = async (): Promise<number> => {
      const errno = await steps.lookAndChange(look, (files) => this.remove(files))
      // From here on it is only this one.
      if (errno === -StoreErrno.NOTEMPTY) this.ino = walk.found.ino
      return errno
    }
    const open = (): Promise<number> =>
      steps.lookAndChange(look, (files) =>
        walk.again((name, asked) => files.open(name, TO_EMPTY, 0, byName(asked))),
      )
    const top = {
      name: path,
      get user() {
        return walk.user
      },
      open,
      remove,
    }
    return new Emptying(steps, top).run()
  }
  /** Whether the name can go away. */
  private look(): number {
    const { folder, ino, path, walk } = this
    const user = folder.reach(walk, path, End.NAME, Links.NONE)
    if (user < 0) return user
    if (walk.name === "") return -StoreErrno.INVAL
    if (!walk.isThere) return -StoreErrno.NOENT
    // Emptying changes the directory version. After the first attempt, pin its identity.
    if (ino === undefined) mustBe(this.expected, walk)
    if (ino !== undefined && walk.found.ino !== ino) throw stale("The directory was replaced")
    return walk.hasSlash && !isDirectory(walk) ? -StoreErrno.NOTDIR : user
  }
  private remove(files: PageFilesInRust): number | undefined {
    const { walk } = this
    return walk.again(
      (path, asked) => {
        const beside = byName(asked)
        return isDirectory(walk) ? files.rmdir(path, beside) : files.unlink(path, beside)
      },
      this.ino === undefined && this.expected !== undefined,
    )
  }
}
