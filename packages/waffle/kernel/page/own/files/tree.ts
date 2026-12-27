/** Directories and names: listing, removing and moving them. `ways.ts` makes them. */
import { Errno } from "../../../../vfs/errno.ts"
import { ModeBit } from "../../../abi/wire.ts"
import {
  ActsAs,
  FactsText,
  FileType,
  newStat,
  OpenFlag,
  type FilesInRust,
  type PageFilesInRust,
  ROOT_INO,
  type SaidBeside,
  StoreErrno,
  type StoreStat,
  USER,
} from "../../../core.ts"
import type { PageFiles } from "../../page-files.ts"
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
import { hasVolumes } from "./volumes.ts"
import type { Ways } from "./ways.ts"

const TOP = "/"
/** Somebody who fills a directory all the time cannot keep the page busy forever. */
const TRIES = 5

interface Listed {
  readonly name: string
  readonly ino: number
  readonly type: number
}
/** Makes a change to a name, and answers what it answers. With the core in Rust it is told what goes beside the call. */
type Act = (
  work: () => number,
  inRust: (rust: PageFilesInRust, beside: SaidBeside) => number | undefined,
) => Promise<number>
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
      return rust.readdir(handle, 0, add)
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
      await this.ways.makeAll(above(name))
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
    // It fails with these names. That has to be known before the first file in it goes away.
    if (lastOf(name) === "." || lastOf(name) === "..")
      must(
        await steps.changeNames(
          [name],
          () => files.rmdir(ROOT_INO, name),
          (rust, acts) => rust.rmdir(name, { acts }),
        ),
        name,
      )
    if (name === TOP) throw failure(StoreErrno.BUSY, name)
    // The path can lead to another directory each time. So each change is to the one that this look has just found without a volume.
    const expected = newStat()
    const act: Act = (work, inRust) =>
      steps.lookAndChange(
        () => this.lookForVolumes(name, expected),
        work,
        (rust) => inRust(rust, { acts: ActsAs.Name, expected }),
      )
    await this.removeAll(ROOT_INO, name, act)
  }
  /** Who may change this name, or why nobody may: `BUSY` when a volume is mounted in the directory. `into` is what has the name. */
  private lookForVolumes(name: string, into: StoreStat): number {
    const { files, steps } = this
    const { inRust } = files
    if (inRust) return this.lookInRust(inRust, name, into)
    const user = steps.rights.at([name])
    const errno = user < 0 ? user : files.stat(ROOT_INO, name, false, into)
    if (errno < 0) return errno
    return hasVolumes(files, into.row) ? -StoreErrno.BUSY : user
  }
  /** The same. The call that makes the change finds out itself who may. */
  private lookInRust(rust: PageFilesInRust, name: string, into: StoreStat): number {
    const facts = rust.look(name, { wants: FactsText.VOLUMES })
    // It is a directory of `/proc`, and nobody removes one.
    if (facts === -StoreErrno.XDEV) return -StoreErrno.PERM
    if (typeof facts !== "object") return rust.sure(facts)
    if (!facts.stat) return -StoreErrno.NOENT
    Object.assign(into, facts.stat)
    return facts.hasVolumes ? -StoreErrno.BUSY : ROOT
  }
  /** `act` says for whom the names in `from` are changed. All that is in the directory goes for the same one. */
  private async removeAll(from: number, name: string, act: Act): Promise<void> {
    const { files } = this
    for (let tries = 0; ; tries++) {
      const errno = await act(
        () => files.rmdir(from, name),
        (rust, beside) => rust.rmdir(name, beside),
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
      (rust, beside) => rust.unlink(name, beside),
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
      (rust, beside) => {
        const opened = rust.open(name, flags, 0, beside)
        user = rust.uid
        return opened
      },
    )
    if (handle === -StoreErrno.NOENT) return
    await steps.using(must(handle, name), name, () => this.removeIn(handle, name, user))
  }
  private async removeIn(handle: number, name: string, user: number): Promise<void> {
    const { files, steps } = this
    const row = files.inoOf(handle)
    const act: Act = (work, inRust) =>
      steps.attempt(work, user, (rust, acts) => inRust(rust, { acts, from: row }))
    for (const { name: child, type } of await this.listOpen(handle, name)) {
      const isDirectory = type === FileType.DIR
      const errno = isDirectory ? 0 : await this.removeFile(row, child, act)
      if (isDirectory || errno === -StoreErrno.ISDIR) await this.removeAll(row, child, act)
      else if (errno < 0 && errno !== -StoreErrno.NOENT) throw failure(-errno, child)
    }
  }
}
