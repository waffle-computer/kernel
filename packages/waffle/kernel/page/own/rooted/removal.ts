/**
 * What goes from a folder: a file, a link, or a directory with all that is in it. No link is followed, neither in the path nor in the
 * tree. What is below the name is emptied as by `filesystem.remove()`.
 */
import { inTypeScript } from "../files-in-typescript.ts"
import type { PageFilesInRust } from "../../../core.ts"
import { Errno as StoreErrno } from "../../../tables/files.ts"
import type { PageFiles } from "../../page-files.ts"
import { Emptying, TO_EMPTY } from "../files/emptying.ts"
import type { Steps } from "../files/steps.ts"
import { byName, type Folder, isDirectory, stale } from "./folder.ts"
import { End, Links } from "./walk.ts"
import { type Walker, walkerOf } from "./walker.ts"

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
  run(): Promise<boolean> {
    const { files, path, steps, walk } = this
    const look = (): number => this.look()
    const remove = async (): Promise<number> => {
      const errno = await steps.lookAndChange(
        look,
        () => this.removeNow(),
        (rust) => this.removeInRust(rust),
      )
      // From here on it is only this one.
      if (errno === -StoreErrno.NOTEMPTY) this.ino = walk.found.ino
      return errno
    }
    const open = (): Promise<number> =>
      steps.lookAndChange(
        look,
        () => inTypeScript(files).open(walk.directory, walk.name, TO_EMPTY, 0),
        (rust) => walk.again((name, asked) => rust.open(name, TO_EMPTY, 0, byName(asked))),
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
    return isDirectory(walk)
      ? inTypeScript(files).rmdir(directory, name)
      : inTypeScript(files).unlink(directory, name)
  }

  private removeInRust(rust: PageFilesInRust): number | undefined {
    const { walk } = this
    return walk.again((path, asked) => {
      const beside = byName(asked)
      return isDirectory(walk) ? rust.rmdir(path, beside) : rust.unlink(path, beside)
    })
  }
}
