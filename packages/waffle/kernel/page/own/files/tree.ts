/** Directories and names: listing, removing and moving them. `ways.ts` makes them. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { ModeBit } from "../../../abi/wire.ts"
import type { FileFacts, PageFilesInRust, SaidBeside } from "../../../core.ts"
import { FileType, ROOT_INO, Errno as StoreErrno } from "../../../tables/files.ts"
import { USER } from "../../../tables/layout.ts"
import type { PageFiles } from "../../page-files.ts"
import { Emptying, TO_EMPTY } from "./emptying.ts"
import { type Listed, namesIn } from "./listing.ts"
import { above, bare, fromStore, lastOf, toStore, within } from "./paths.ts"
import {
  failure,
  type Found,
  type FoundWhole,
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
  private nameOfDirectory(name: string): Promise<string | undefined> {
    const look = (handle: number): Promise<string> => this.pathOfOpen(handle, name)
    return orMissing(this.steps.usingDirectory(ROOT_INO, name, look, true))
  }
  private async pathOfOpen(handle: number, name: string): Promise<string> {
    const { files, steps } = this
    let own = ""
    await steps.step(name, () => {
      const path = files.inRust.pathOf(handle)
      if (typeof path === "number") return path
      own = path
      return 0
    })
    return own
  }

  chmod(path: string, mode: number): Promise<void> {
    return this.steps.admit(async () => {
      const { steps } = this
      const name = toStore(path)
      if ((mode & (ModeBit.SET_USER | ModeBit.SET_GROUP)) !== 0)
        throw failure(StoreErrno.NOTSUP, name)
      const isSticky = (mode & ModeBit.STICKY) !== 0
      const there = isSticky ? await steps.look(name, true) : undefined
      if (there && there.type !== FileType.DIR) throw failure(StoreErrno.NOTSUP, name)
      must(await steps.changeFile((rust, acts) => rust.chmod(name, mode, { acts })), name)
    })
  }
  /** Makes the directory for the new name. */
  move(from: string, to: string): Promise<void> {
    return this.steps.admit(async () => {
      const { steps } = this
      const [old, name] = [toStore(from), toStore(to)]
      if (!(await steps.look(bare(old), false))) throw failure(StoreErrno.NOENT, old)
      await this.ways.makeAll(above(name))
      must(await steps.changeNames((rust, acts) => rust.rename(old, name, { acts })), old)
    })
  }

  /** A file or link, or a directory with all that is in it. False when there is none. */
  remove(path: string): Promise<boolean> {
    return this.steps.admit(async () => {
      const { steps } = this
      const name = toStore(path)
      const own = bare(name)
      const there = await steps.look(own, false)
      if (!there) return false
      if (there.type === FileType.DIR) return this.removeDirectory(own, there)
      if (own !== name) throw failure(StoreErrno.NOTDIR, name)
      const errno = await steps.changeNames((rust, acts) => rust.unlink(own, { acts }))
      if (errno < 0 && errno !== -StoreErrno.NOENT) throw failure(-errno, own)
      return errno === 0
    })
  }
  /** Only this directory goes, as with `rm -r`. Another one that gets its name meanwhile stays, and ends it. */
  private async removeDirectory(name: string, directory: FileFacts): Promise<boolean> {
    const { steps } = this
    // It fails with these names. That has to be known before the first file in it goes away.
    if (lastOf(name) === "." || lastOf(name) === "..")
      must(await steps.changeNames((rust, acts) => rust.rmdir(name, { acts })), name)
    if (name === TOP) throw failure(StoreErrno.BUSY, name)
    const act = async (
      change: (rust: PageFilesInRust, beside: SaidBeside) => number | undefined,
    ): Promise<number> => {
      const result = await steps.changeNameOf(directory, change)
      if (result === -StoreErrno.AGAIN) throw await this.replaced(name, directory)
      return result
    }
    const top = {
      name,
      user: USER,
      open: () =>
        act((rust, beside) => {
          const handle = rust.open(name, TO_EMPTY, 0, beside)
          top.user = rust.uid
          return handle
        }),
      remove: () => act((rust, beside) => rust.rmdir(name, beside)),
    }
    return new Emptying(steps, top).run()
  }
  private async replaced(name: string, directory: FileFacts): Promise<VfsErrnoError> {
    const now = await this.steps.look(name, false)
    if (now && now.volume !== directory.volume) return failure(StoreErrno.XDEV, name)
    return new VfsErrnoError(Errno.ESTALE, `The directory was replaced: ${fromStore(name)}`)
  }
}
