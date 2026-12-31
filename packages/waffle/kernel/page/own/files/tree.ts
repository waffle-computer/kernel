/** Directories and names: listing, removing and moving them. `ways.ts` makes them. */
import { inTypeScript } from "../files-in-typescript.ts"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { ModeBit } from "../../../abi/wire.ts"
import type { FileFacts, FilesInRust, PageFilesInRust, SaidBeside } from "../../../core.ts"
import { FileType, newStat, ROOT_INO, Errno as StoreErrno } from "../../../tables/files.ts"
import { USER } from "../../../tables/layout.ts"
import type { PageFiles } from "../../page-files.ts"
import { Emptying, TO_EMPTY } from "./emptying.ts"
import { type Listed, namesIn } from "./listing.ts"
import { above, bare, fromStore, lastOf, toStore, within } from "./paths.ts"
import {
  failure,
  type Found,
  type FoundWhole,
  type InRust,
  isErrno,
  must,
  orMissing,
  type Steps,
} from "./steps.ts"
import type { Ways } from "./ways.ts"

const TOP = "/"
/** A directory that changes all the time cannot keep the page busy forever. */
const TRIES = 5

export interface Looked extends Found {
  /** Only of a directory. */
  readonly children?: ReadonlyMap<string, Found>
}
/** Where a path really is. */
export interface Resolved extends Found {
  readonly path: string
}

export class Tree {
  constructor(
    private readonly files: PageFiles,
    private readonly steps: Steps,
    private readonly ways: Ways,
  ) {}

  /** Nothing when there is no such file. */
  find(path: string, follow: boolean): Promise<FoundWhole | undefined> {
    return this.steps.admit(async () => this.steps.findWhole(ROOT_INO, toStore(path), follow))
  }
  /** The same without following a link, and a directory with all that is in it. */
  lookup(path: string): Promise<Looked | undefined> {
    return this.steps.admit(async () => {
      const name = toStore(path)
      for (let tries = 1; ; tries++) {
        const found = await this.steps.find(ROOT_INO, name, false)
        if (found?.stat.type !== FileType.DIR) return found
        const directory = await this.openedWithChildren(name, tries === TRIES)
        if (directory) return directory
      }
    })
  }
  /** What is there now may be another directory than before, so all is of the one that was opened. Nothing when it is none any more. */
  private async openedWithChildren(name: string, isLast: boolean): Promise<Looked | undefined> {
    const { steps } = this
    const look = async (handle: number): Promise<Looked> => ({
      stat: await steps.statOpen(handle, name),
      children: await this.childrenOf(handle, name),
    })
    try {
      return await steps.usingDirectory(ROOT_INO, name, look)
    } catch (error) {
      if (isLast || !isErrno(error, Errno.ENOENT, Errno.ENOTDIR, Errno.ELOOP)) throw error
      return undefined
    }
  }
  private async childrenOf(handle: number, name: string): Promise<Map<string, Found>> {
    const row = this.files.inoOf(handle)
    const all = new Map<string, Found>()
    for (const { name: child, ino } of await namesIn(this.steps, handle, name)) {
      const found = await this.steps.find(row, child, false)
      // Otherwise it is gone, or another one has its name by now.
      if (found?.stat.ino === ino) all.set(fromStore(child), found)
    }
    return all
  }
  /** The paths of all that is below a directory and is no directory. Links in it are not followed. */
  paths(path: string): Promise<string[]> {
    return this.steps.admit(async () => {
      const all: string[] = []
      const top = bare(toStore(path))
      const directories = [top]
      for (const directory of directories)
        for (const { name, type } of await this.namesNow(directory, directory === top)) {
          const child = within(directory, name)
          if (type === FileType.DIR) directories.push(child)
          else all.push(fromStore(child))
        }
      return all
    })
  }
  /** None when somebody has removed or replaced it meanwhile. */
  private async namesNow(name: string, isTop: boolean): Promise<Listed[]> {
    const list = (handle: number): Promise<Listed[]> => namesIn(this.steps, handle, name)
    try {
      return await this.steps.usingDirectory(ROOT_INO, name, list, isTop)
    } catch (error) {
      const isGone = isErrno(error, Errno.ENOENT)
      if (isGone || (!isTop && isErrno(error, Errno.ENOTDIR, Errno.ELOOP))) return []
      throw error
    }
  }
  /** Where a path leads, with every link on the way followed, but not one at its end. */
  resolve(path: string): Promise<Resolved | undefined> {
    return this.steps.admit(async () => {
      if (!path.startsWith(TOP)) throw failure(StoreErrno.INVAL, path)
      const name = toStore(path)
      const found = await this.steps.find(ROOT_INO, name, false)
      if (!found) return undefined
      if (found.stat.type === FileType.DIR) {
        const own = await this.nameOfDirectory(name)
        return own === undefined ? undefined : { ...found, path: fromStore(own) }
      }
      const parent = await this.nameOfDirectory(above(name))
      if (parent === undefined) return undefined
      return { ...found, path: fromStore(within(parent, lastOf(name))) }
    })
  }
  private async nameOfDirectory(name: string): Promise<string | undefined> {
    const { files, steps } = this
    const { inRust } = files
    if (inRust) {
      const look = (handle: number): Promise<string> => this.pathOfOpen(inRust, handle, name)
      return orMissing(steps.usingDirectory(ROOT_INO, name, look, true))
    }
    const stat = newStat()
    let own = ""
    const work = (): number => {
      const errno = files.stat(ROOT_INO, name, true, stat)
      const path = errno < 0 ? errno : files.pathOf(stat.row)
      if (typeof path === "number") return path
      own = path
      return 0
    }
    const errno = await orMissing(steps.step(name, work))
    return errno === undefined ? undefined : own
  }
  private async pathOfOpen(inRust: FilesInRust, handle: number, name: string): Promise<string> {
    let own = ""
    await this.steps.step(name, () => {
      const path = inRust.pathOf(handle)
      if (typeof path === "number") return path
      own = path
      return 0
    })
    return own
  }

  chmod(path: string, mode: number): Promise<void> {
    return this.steps.admit(async () => {
      const { files, steps } = this
      const name = toStore(path)
      if ((mode & (ModeBit.SET_USER | ModeBit.SET_GROUP)) !== 0)
        throw failure(StoreErrno.NOTSUP, name)
      const isSticky = (mode & ModeBit.STICKY) !== 0
      const there = isSticky ? await steps.look(name, true) : undefined
      if (there && there.type !== FileType.DIR) throw failure(StoreErrno.NOTSUP, name)
      const change = (): number => inTypeScript(files).chmod(ROOT_INO, name, mode)
      const inRust: InRust = (rust, acts) => rust.chmod(name, mode, { acts })
      must(await steps.changeFile(name, change, inRust), name)
    })
  }
  /** Makes the directory for the new name. */
  move(from: string, to: string): Promise<void> {
    return this.steps.admit(async () => {
      const { files, steps } = this
      const [old, name] = [toStore(from), toStore(to)]
      if (!(await steps.look(bare(old), false))) throw failure(StoreErrno.NOENT, old)
      await this.ways.makeAll(above(name))
      const rename = (): number => inTypeScript(files).rename(ROOT_INO, old, ROOT_INO, name)
      const inRust: InRust = (rust, acts) => rust.rename(old, name, { acts })
      must(await steps.changeNames([old, name], rename, inRust), old)
    })
  }

  /** A file or link, or a directory with all that is in it. False when there is none. */
  remove(path: string): Promise<boolean> {
    return this.steps.admit(async () => {
      const { files, steps } = this
      const name = toStore(path)
      const own = bare(name)
      const there = await steps.look(own, false)
      if (!there) return false
      if (there.type === FileType.DIR) return this.removeDirectory(own, there)
      if (own !== name) throw failure(StoreErrno.NOTDIR, name)
      const errno = await steps.changeNames(
        [own],
        () => inTypeScript(files).unlink(ROOT_INO, own),
        (rust, acts) => rust.unlink(own, { acts }),
      )
      if (errno < 0 && errno !== -StoreErrno.NOENT) throw failure(-errno, own)
      return errno === 0
    })
  }
  /** Only this directory goes, as with `rm -r`. Another one that gets its name meanwhile stays, and ends it. */
  private async removeDirectory(name: string, directory: FileFacts): Promise<boolean> {
    const { files, steps } = this
    // It fails with these names. That has to be known before the first file in it goes away.
    if (lastOf(name) === "." || lastOf(name) === "..")
      must(
        await steps.changeNames(
          [name],
          () => inTypeScript(files).rmdir(ROOT_INO, name),
          (rust, acts) => rust.rmdir(name, { acts }),
        ),
        name,
      )
    if (name === TOP) throw failure(StoreErrno.BUSY, name)
    const act = async (
      work: () => number,
      inRust: (rust: PageFilesInRust, beside: SaidBeside) => number | undefined,
    ): Promise<number> => {
      const result = await steps.changeNameOf(name, directory, work, inRust)
      if (result === -StoreErrno.AGAIN) throw await this.replaced(name, directory)
      return result
    }
    const top = {
      name,
      user: USER,
      open: () =>
        act(
          () => {
            top.user = inTypeScript(files).uid
            return inTypeScript(files).open(ROOT_INO, name, TO_EMPTY, 0)
          },
          (rust, beside) => {
            const handle = rust.open(name, TO_EMPTY, 0, beside)
            top.user = rust.uid
            return handle
          },
        ),
      remove: () =>
        act(
          () => inTypeScript(files).rmdir(ROOT_INO, name),
          (rust, beside) => rust.rmdir(name, beside),
        ),
    }
    return new Emptying(steps, top).run()
  }
  private async replaced(name: string, directory: FileFacts): Promise<VfsErrnoError> {
    const now = await this.steps.look(name, false)
    if (now && now.volume !== directory.volume) return failure(StoreErrno.XDEV, name)
    return new VfsErrnoError(Errno.ESTALE, `The directory was replaced: ${fromStore(name)}`)
  }
}
