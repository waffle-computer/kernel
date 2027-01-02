/**
 * A folder that paths cannot leave, and what the page does with the names in it. Each call looks at its path, see `walk.ts`. The core
 * looks once more in the hold of the lock that makes the change, see `Steps.lookAndChange`. So whatever others do to the tree happens
 * before or after both.
 *
 * System folders start as root. A folder opened as the programs' user keeps that identity for the entire walk,
 * just as a system folder does after following a link that a program may have put there.
 */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import {
  ActsAs,
  type AskedPath,
  FactsText,
  PathHow,
  type PageFilesInRust,
  type SaidBeside,
} from "../../../core.ts"
import {
  FileType,
  OpenFlag,
  ROOT_INO,
  Errno as StoreErrno,
  type Stat as StoreStat,
} from "../../../tables/files.ts"
import { USER } from "../../../tables/layout.ts"
import type { PageFiles } from "../../page-files.ts"
import type { EntryVersion } from "../../types/rooted.ts"
import { ROOT } from "../files/rights.ts"
import { failure, must, type Steps } from "../files/steps.ts"
import { type Entry, entryVersion, isSameVersion } from "./versions.ts"
import { End, type Links, type Start } from "./walk.ts"
import { WalkInRust } from "./walk-in-rust.ts"
import type { Walker } from "./walker.ts"

/** Somebody who takes directories away all the time cannot keep the page busy forever. */
const TRIES = 5
/** Taken from the mode of what the page makes, as for root's shell. */
export const UMASK = 0o022

export interface HowToOpen {
  readonly asUser: boolean
  readonly links: Links
  /** The folder is only good as long as it has this name. Otherwise it stays the same one, whatever its name. */
  readonly keepsName: boolean
}
/** A file or directory, and by which name it was found. */
export interface Named extends Entry {
  readonly stat: StoreStat
}
/** Looks at what a path led to. Answers for whom the page goes on, or an errno. */
export type Look = (walk: Walker) => number
/** Changes what the path led to, see `Walker.again`. */
export type Change = (files: PageFilesInRust, walk: Walker) => number | undefined

export const stale = (why: string): VfsErrnoError => new VfsErrnoError(Errno.ESTALE, why)
export const named = ({ found, directoryIno, name }: Walker): Named => ({
  stat: { ...found, times: found.times.slice(), source: found.source.slice() },
  directoryIno,
  name,
})
/** Throws when what was found is another one than the caller has seen. */
export function mustBe(expected: EntryVersion | undefined, walk: Walker): void {
  if (!expected) return
  const isSame = walk.isThere && isSameVersion(entryVersion(walk.found, walk), expected)
  if (!isSame) throw stale("The file is not the expected version")
}
export const isDirectory = ({ isThere, found }: Walker): boolean =>
  isThere && found.type === FileType.DIR
/** An errno when nothing has the name, or no directory although a slash asks for one. */
export function mustBeThere(walk: Walker): number {
  if (!walk.isThere) return -StoreErrno.NOENT
  return walk.hasSlash && !isDirectory(walk) ? -StoreErrno.NOTDIR : walk.user
}
/** An errno when something has the name, or when a slash asks for a directory. What gets a name here is none. */
function mustBeFree({ hasSlash, isThere, user }: Walker): number {
  if (isThere) return -StoreErrno.EXIST
  return hasSlash ? -StoreErrno.NOENT : user
}

/** For a call that only looks. */
const nothing = (): number => 0
export const byName = (asked: AskedPath): SaidBeside => ({ acts: ActsAs.Name, ...asked })
const makingDir =
  (mode: number): Change =>
  (files, walk) =>
    walk.again((name, asked) => files.mkdir(name, mode, byName(asked)))

export class Folder {
  private state: "open" | "moved" | "closed" = "open"
  /** What `Head.MOVED` was when the folder had its name, see `Start.moved`. */
  private moved = 0

  private constructor(
    readonly files: PageFiles,
    readonly steps: Steps,
    private readonly start: Start & { readonly volume: number },
    /** Keeps the directory while it is a folder. */
    private readonly handle: number,
    /** The name that it must have, if any. */
    private readonly path: string | undefined,
  ) {}

  static async open(steps: Steps, path: string, how: HowToOpen): Promise<Folder> {
    const { files } = steps
    const { links, keepsName, asUser } = how
    const top = { row: ROOT_INO, ino: 0, links, user: asUser ? USER : ROOT }
    const walk = new WalkInRust(files.inRust, FactsText.PLACE)
    let own: string | undefined
    const look = (): number => {
      const user = walk.to(top, path, End.FILE)
      if (user < 0) return user
      if (!walk.isThere) return -StoreErrno.NOENT
      // A file has no path that could be told.
      if (!isDirectory(walk)) return -StoreErrno.NOENT
      const now = walk.place()
      if (typeof now === "number") return now
      own = now
      return user
    }
    const flags = OpenFlag.DIRECTORY | OpenFlag.PATH | OpenFlag.NOFOLLOW
    const open = (rust: PageFilesInRust): number | undefined =>
      walk.again((name, asked) => rust.open(name, flags, 0, byName(asked)))
    const handle = must(await steps.lookAndChange(look, open), path)
    const { ino, volume } = walk.found
    const start = { row: files.inoOf(handle), ino, volume, links, user: walk.user, keepsName }
    return new Folder(files, steps, start, handle, keepsName ? own : undefined)
  }
  get user(): number {
    return this.start.user
  }
  get volume(): number {
    return this.start.volume
  }
  /** The row of its directory. */
  get row(): number {
    return this.start.row
  }
  /** The number of its directory. */
  get ino(): number {
    return this.start.ino
  }
  async close(): Promise<void> {
    if (this.state === "closed") return
    this.state = "closed"
    await this.steps.step(this.path ?? ".", () => this.files.close(this.handle))
  }

  /** Where it is now, from the root of everything on. */
  place(): string | number {
    return this.files.inRust.pathOf(this.handle)
  }

  mustBeOpen(): void {
    if (this.state === "closed") throw new VfsErrnoError(Errno.EBADF, "The folder is closed")
  }
  /** Throws when the folder is closed, or no longer where it was. `BLOCK` when names have to come from the disk. */
  private check(): number {
    const { path, start } = this
    this.mustBeOpen()
    if (this.state === "open" && path !== undefined) {
      const row = this.lookAt(path)
      if (row < 0 && row !== -StoreErrno.NOENT && row !== -StoreErrno.NOTDIR) return row
      if (row !== start.row) this.state = "moved"
    }
    if (this.state === "moved") throw stale("The folder was moved, replaced or removed")
    return 0
  }
  /** The row of what has this name, or why there is none. */
  private lookAt(path: string): number {
    const { inRust } = this.files
    const how = this.user === ROOT ? undefined : PathHow.AS_USER
    const facts = inRust.look(path, { how })
    if (typeof facts !== "object") return inRust.sure(facts)
    if (!facts.stat) return -StoreErrno.NOENT
    this.moved = facts.moved
    return facts.stat.row
  }
  /**
   * For the first half of `Steps.lookAndChange`: follows a path, and answers for whom the page acts there. `links` can only be
   * stricter than what the folder allows.
   */
  reach(walk: Walker, path: string, end: End, links = this.start.links): number {
    const errno = this.check()
    if (errno < 0) return errno
    return walk.to({ ...this.start, links, moved: this.moved }, path, end)
  }
  /** Follows a path, looks at what is there, and changes something, as `Steps.lookAndChange`. */
  async at(path: string, end: End, look: Look, change: Change): Promise<number> {
    const walk = this.walk()
    const first = (): number => {
      const user = this.reach(walk, path, end)
      return user < 0 ? user : look(walk)
    }
    return must(await this.steps.lookAndChange(first, (files) => change(files, walk)), path)
  }
  private walk(): Walker {
    return new WalkInRust(this.files.inRust)
  }
  /** The same with two paths, which may be in two folders. */
  private async between(
    source: Folder,
    [from, to]: readonly [string, string],
    look: (from: Walker, to: Walker) => void,
    change: (
      files: PageFilesInRust,
      from: string,
      to: string,
      beside: SaidBeside,
    ) => number | undefined,
    expected?: EntryVersion,
  ): Promise<void> {
    const [old, next] = [this.walk(), this.walk()]
    const first = (): number => {
      if (source.volume !== this.volume) return -StoreErrno.XDEV
      if (source.user !== this.user) return -StoreErrno.PERM
      const user = source.reach(old, from, End.NAME)
      if (user < 0) return user
      if (!old.isThere) return -StoreErrno.NOENT
      mustBe(expected, old)
      const other = this.reach(next, to, End.NAME)
      if (other < 0) return other
      look(old, next)
      return user === ROOT ? other : user
    }
    const both = (files: PageFilesInRust): number | undefined =>
      old.again(
        (path, asked) =>
          next.again((otherPath, other) =>
            change(files, path, otherPath, { acts: ActsAs.Name, ...asked, other }),
          ),
        expected !== undefined,
      )
    must(await this.steps.lookAndChange(first, both), from)
  }

  async find(path: string, follow: boolean): Promise<Named> {
    let found: Named | undefined
    const look: Look = (walk) => {
      const user = mustBeThere(walk)
      if (user >= 0) found = named(walk)
      return user
    }
    // With a slash at its end, a path means the directory, as on Linux.
    const end = follow || path.endsWith("/") ? End.FILE : End.ITSELF
    await this.at(path, end, look, nothing)
    return found!
  }
  async readLink(path: string): Promise<string> {
    let target = ""
    const look: Look = (walk) => {
      if (!walk.isThere) return -StoreErrno.NOENT
      const text = walk.target()
      if (typeof text === "number") return text
      target = text
      return walk.user
    }
    await this.at(path, End.ITSELF, look, nothing)
    return target
  }

  async makeDir(path: string, mode: number): Promise<void> {
    await this.at(path, End.NAME, ({ user }) => user, makingDir(mode & ~UMASK))
  }
  /** With all directories that it needs. Each is one hold, and each begins at the folder again. */
  async makeDirs(path: string, mode: number): Promise<void> {
    const most = path.split("/").length + TRIES
    for (let made = 0; made < most; made++) if (await this.isWhole(path, mode)) return
    throw failure(StoreErrno.NOENT, path)
  }
  /** Makes the first directory that is missing, or finds that there is none. */
  private async isWhole(path: string, mode: number): Promise<boolean> {
    const walk = this.walk()
    let isDone = false
    const look = (): number => {
      const user = this.reach(walk, path, End.FILE)
      const isShort = user === -StoreErrno.NOENT && walk.name !== ""
      if (user < 0 && !isShort) return user
      if (walk.isThere && !isDirectory(walk)) return -StoreErrno.EXIST
      isDone = walk.isThere
      // Nobody can go up from a directory that is not there, and a link that leads nowhere is none.
      if (!isDone && (walk.goesUp || !walk.isOwnName)) return -StoreErrno.NOENT
      return walk.user
    }
    const makeOne = makingDir(mode & ~UMASK)
    const make = (files: PageFilesInRust): number | undefined => (isDone ? 0 : makeOne(files, walk))
    must(await this.steps.lookAndChange(look, make), path)
    return isDone
  }

  async link(source: Folder, from: string, to: string): Promise<void> {
    const look = (old: Walker, next: Walker): void => {
      if (old.hasSlash && !isDirectory(old)) throw failure(StoreErrno.NOTDIR, from)
      must(mustBeFree(next), to)
    }
    await this.between(source, [from, to], look, (files, path, other, beside) =>
      files.link(path, other, beside),
    )
  }
  async makeLink(target: string, path: string): Promise<void> {
    await this.at(path, End.NAME, mustBeFree, (files, walk) =>
      walk.again((name, asked) => files.symlink(target, name, byName(asked))),
    )
  }
  async rename(
    from: string,
    to: string,
    mustBeNew: boolean,
    expected?: EntryVersion,
  ): Promise<void> {
    const look = (old: Walker, next: Walker): void => {
      const wantsDirectory = old.hasSlash || next.hasSlash
      if (wantsDirectory && !isDirectory(old)) throw failure(StoreErrno.NOTDIR, from)
      if (mustBeNew && next.isThere) throw failure(StoreErrno.EXIST, to)
    }
    await this.between(
      this,
      [from, to],
      look,
      (files, path, other, beside) => files.rename(path, other, beside),
      expected,
    )
  }

  /** False when there is no such name. */
  async unlink(path: string, expected?: EntryVersion): Promise<boolean> {
    let isThere = false
    const look: Look = (walk) => {
      isThere = walk.isThere
      mustBe(expected, walk)
      if (!isThere) return walk.hasSlash ? -StoreErrno.NOENT : walk.user
      if (isDirectory(walk)) return -StoreErrno.ISDIR
      return walk.hasSlash ? -StoreErrno.NOTDIR : walk.user
    }
    const take: Change = (files, walk) =>
      walk.again((name, asked) => files.unlink(name, byName(asked)), expected !== undefined)
    await this.at(path, End.NAME, look, (files, walk) => (isThere ? take(files, walk) : 0))
    return isThere
  }
  async removeDir(path: string): Promise<void> {
    const look: Look = ({ isThere, user }) => (isThere ? user : -StoreErrno.NOENT)
    await this.at(path, End.NAME, look, (files, walk) =>
      walk.again((name, asked) => files.rmdir(name, byName(asked))),
    )
  }

  /** Answers what the file is from then on. */
  async chmod(path: string, mode: number, expected?: EntryVersion): Promise<EntryVersion> {
    let version: EntryVersion | undefined
    const look: Look = (walk) => {
      const errno = mustBeThere(walk)
      if (errno < 0) return errno
      mustBe(expected, walk)
      version = entryVersion({ ...walk.found, mode }, walk)
      return walk.owner()
    }
    await this.at(path, End.FILE, look, (files, walk) =>
      // The version tells of all that the file is, so nothing else may change it meanwhile.
      walk.again((name, asked) => files.chmod(name, mode, { acts: ActsAs.File, ...asked }), true),
    )
    return version!
  }
  async setTimes(
    path: string,
    follow: boolean,
    accessed: bigint | undefined,
    modified: bigint | undefined,
  ): Promise<void> {
    const look: Look = (walk) => {
      const errno = mustBeThere(walk)
      return errno < 0 ? errno : walk.owner()
    }
    await this.at(path, follow ? End.FILE : End.ITSELF, look, (files, walk) =>
      walk.again((name, asked) =>
        files.utimes(name, accessed, modified, { acts: ActsAs.File, ...asked }),
      ),
    )
  }
}
