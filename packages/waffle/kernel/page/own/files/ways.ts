/** Making directories. A start needs that for what it mounts, and the other calls of the page come later. */
import { inTypeScript } from "../files-in-typescript.ts"
import { Errno } from "../../../../vfs/errno.ts"
import type { PageFiles } from "../../page-files.ts"
import { FileType, ROOT_INO, Errno as StoreErrno } from "../../../tables/files.ts"
import { above, toStore } from "./paths.ts"
import { ROOT } from "./rights.ts"
import { failure, isErrno, type Steps } from "./steps.ts"

const NEW_DIRECTORY = 0o755

export class Ways {
  constructor(
    private readonly files: PageFiles,
    private readonly steps: Steps,
  ) {}

  /** A directory with all that it is in. */
  makeDirs(path: string): Promise<void> {
    return this.steps.admit(async () => {
      const name = toStore(path)
      const own = await this.steps.look(name, false)
      if (own && own.type !== FileType.DIR && own.type !== FileType.LINK)
        throw failure(StoreErrno.EXIST, name)
      await this.makeAll(name)
    })
  }
  /** The directories that a new file needs. A name that ends like that of a directory is none for a file. */
  async makeWay(name: string): Promise<void> {
    if (/\/\.{0,2}$/.test(name)) throw failure(StoreErrno.NOENT, name)
    await this.makeAll(above(name))
  }
  async makeAll(name: string): Promise<void> {
    const { steps } = this
    const there = await steps.look(name, true)
    if (there?.type === FileType.DIR) return
    if (there) throw failure(StoreErrno.NOTDIR, name)
    const parts = name.split("/").filter((part) => part !== "" && part !== ".")
    const paths = parts.map((_, at) => `/${parts.slice(0, at + 1).join("/")}`)
    let first = 0
    while (first < paths.length && (await steps.look(paths[first]!, true))) first++
    // Nobody can go up from a directory that is not there.
    if (parts.includes("..", first)) throw failure(StoreErrno.NOENT, name)
    for (const next of paths.slice(first)) await this.makeOne(next)
  }
  private async makeOne(name: string): Promise<void> {
    const { files, steps } = this
    try {
      await steps.asOwner(
        name,
        () => inTypeScript(files).mkdir(ROOT_INO, name, NEW_DIRECTORY),
        (rust, acts) => rust.mkdir(name, NEW_DIRECTORY, { acts }),
      )
    } catch (error) {
      if (!isErrno(error, Errno.EEXIST)) throw error
      // Somebody else has made it meanwhile, or it is a link that leads nowhere.
      const there = await steps.look(name, true)
      if (there?.type === FileType.DIR) return
      throw failure(there ? StoreErrno.NOTDIR : StoreErrno.NOENT, name)
    }
    const made = await steps.look(name, false)
    if (made?.uid === ROOT) await steps.giveAway(name, made)
  }
}
