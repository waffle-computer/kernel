/** Directories and names: making, listing, removing and moving them. */
import { Errno } from "../../../../vfs/errno.ts"
import { BLOCK } from "../../../abi/calls.ts"
import { ModeBit } from "../../../abi/wire.ts"
import {
  type Files,
  FileType,
  MountField,
  mountRow,
  newStat,
  OpenFlag,
  ROOT_INO,
  StoreErrno,
  USER,
  volumesOf,
} from "../../../core.ts"
import { above, bare, fromStore, lastOf, toStore, within } from "./paths.ts"
import { ROOT } from "./rights.ts"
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

const NEW_DIRECTORY = 0o755
const TOP = "/"
/** Somebody who fills a directory all the time cannot keep the page busy forever. */
const TRIES = 5

interface Listed {
  readonly name: string
  readonly ino: number
  readonly type: number
}
/** Makes a change, and answers what it answers. */
type Act = (work: () => number, inRust?: InRust) => Promise<number>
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
    private readonly files: Files,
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
  private async makeAll(name: string): Promise<void> {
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
        () => files.mkdir(ROOT_INO, name, NEW_DIRECTORY),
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
    for (const { name: child, ino } of await this.listOpen(handle, name)) {
      const found = await this.steps.find(row, child, false)
      // Otherwise it is gone, or another one has its name by now.
      if (found?.stat.ino === ino) all.set(fromStore(child), found)
    }
    return all
  }
  /** The names in a directory, in the order in which they were made. */
  private async listOpen(handle: number, name: string): Promise<Listed[]> {
    let all: Listed[] = []
    const add = (each: string, ino: number, type: number): boolean => {
      if (each !== "." && each !== "..") all.push({ name: each, ino, type })
      return true
    }
    const inTypeScript = (): number => {
      all = []
      return this.files.readdir(handle, 0, add)
    }
    const inRust: InRust = (rust) => {
      all = []
      return rust.readdir(handle, add)
    }
    await this.steps.step(name, inTypeScript, ROOT, inRust)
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
    const list = (handle: number): Promise<Listed[]> => this.listOpen(handle, name)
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
    const { files } = this
    const stat = newStat()
    let own = ""
    const work = (): number => {
      const errno = files.stat(ROOT_INO, name, true, stat)
      const path = errno < 0 ? errno : files.pathOf(stat.row)
      if (typeof path === "number") return path
      own = path
      return 0
    }
    const errno = await orMissing(this.steps.step(name, work))
    return errno === undefined ? undefined : own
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
      const change = (): number => files.chmod(ROOT_INO, name, mode)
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
      await this.makeAll(above(name))
      const rename = (): number => files.rename(ROOT_INO, old, ROOT_INO, name)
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
      if (there.type === FileType.DIR) {
        await this.removeDirectory(own)
        return true
      }
      if (own !== name) throw failure(StoreErrno.NOTDIR, name)
      const errno = await steps.changeNames(
        [own],
        () => files.unlink(ROOT_INO, own),
        (rust, acts) => rust.unlink(own, { acts }),
      )
      if (errno < 0 && errno !== -StoreErrno.NOENT) throw failure(-errno, own)
      return errno === 0
    })
  }
  private async removeDirectory(name: string): Promise<void> {
    const { files, steps } = this
    const act: Act = (work, inRust) => steps.changeNames([name], work, inRust)
    // It fails with these names. That has to be known before the first file in it goes away.
    if (lastOf(name) === "." || lastOf(name) === "..")
      must(await act(() => files.rmdir(ROOT_INO, name)), name)
    const isInUse = await steps.attempt(() => this.hasMounts(name))
    if (name === TOP || isInUse !== 0) throw failure(StoreErrno.BUSY, name)
    await this.removeAll(ROOT_INO, name, act)
  }
  /** 1 when another volume begins in a directory or below it. Of one that is gone meanwhile the removal says so. */
  private hasMounts(name: string): number {
    const { files } = this
    const own = newStat()
    const errno = files.stat(ROOT_INO, name, false, own)
    if (errno === BLOCK) return BLOCK
    const path = errno < 0 ? errno : files.pathOf(own.row)
    if (typeof path === "number") return 0
    const roots = volumesOf(files.w).map((volume) => files.w[mountRow(volume) + MountField.ROOT]!)
    return Number(roots.some((root) => `${files.pathOf(root)}/`.startsWith(`${path}/`)))
  }
  /** `act` says for whom the names in `from` are changed. All that is in the directory goes for the same one. */
  private async removeAll(from: number, name: string, act: Act): Promise<void> {
    const { files } = this
    for (let tries = 0; ; tries++) {
      const errno = await act(
        () => files.rmdir(from, name),
        (rust, acts) => rust.rmdir(name, { acts, from }),
      )
      if (errno === 0 || errno === -StoreErrno.NOENT) return
      // Somebody can have put something into it since it was emptied.
      if (errno !== -StoreErrno.NOTEMPTY || tries === TRIES) throw failure(-errno, name)
      await this.empty(from, name, act)
    }
  }
  private removeFile(from: number, name: string, act: Act): Promise<number> {
    return act(
      () => this.files.unlink(from, name),
      (rust, acts) => rust.unlink(name, { acts, from }),
    )
  }
  private async empty(from: number, name: string, act: Act): Promise<void> {
    const { files, steps } = this
    let user = USER
    const flags = OpenFlag.READ | OpenFlag.DIRECTORY | OpenFlag.NOFOLLOW
    const handle = await act(
      () => {
        user = files.uid
        return files.open(from, name, flags, 0)
      },
      (rust, acts) => {
        const opened = rust.open(name, flags, 0, { acts, from })
        user = rust.uid
        return opened
      },
    )
    if (handle === -StoreErrno.NOENT) return
    await steps.using(must(handle, name), name, () => this.removeIn(handle, name, user))
  }
  private async removeIn(handle: number, name: string, user: number): Promise<void> {
    const { files, steps } = this
    const act: Act = (work, inRust) => steps.attempt(work, user, inRust)
    const row = files.inoOf(handle)
    for (const { name: child, type } of await this.listOpen(handle, name)) {
      const isDirectory = type === FileType.DIR
      const errno = isDirectory ? 0 : await this.removeFile(row, child, act)
      if (isDirectory || errno === -StoreErrno.ISDIR) await this.removeAll(row, child, act)
      else if (errno < 0 && errno !== -StoreErrno.NOENT) throw failure(-errno, child)
    }
  }
}
