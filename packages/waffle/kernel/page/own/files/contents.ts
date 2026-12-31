/** Whole files: reading and writing them, and changes that ask for the contents first. */
import { inTypeScript as comparison } from "../files-in-typescript.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { FileSizeLimitError } from "../../types/files.ts"
import {
  FileType,
  OpenFlag,
  Errno as StoreErrno,
  type Stat as StoreStat,
} from "../../../tables/files.ts"
import { Proc } from "../../../core.ts"
import type { PageFiles } from "../../page-files.ts"
import { above, bare, fromStore, toStore } from "./paths.ts"
import { ROOT } from "./rights.ts"
import type { Saving } from "./saving.ts"
import { failure, type InRust, isErrno, isSame, must, orMissing, type Steps } from "./steps.ts"
import type { Ways } from "./ways.ts"

/**
 * So much is read or written in one go, so that others get the lock in between. The store changes so much at once, or nothing. Only
 * what programs have mapped changes in smaller parts.
 */
const STEP = 256 * 1024
const PAGE = 4096
const NEW_FILE = 0o644
/** Somebody who changes a file all the time cannot keep the page busy forever. */
const TRIES = 3

/** Contents that are not in the store. `source` says which they are, and `row` who awaits them. */
export type Elsewhere = Pick<StoreStat, "row" | "source">
export interface HowToWrite {
  readonly mode?: number
  /** Only if there is nothing with this name. */
  readonly exclusive?: boolean
  /** Refused before anything changes when the disk cannot keep it. */
  readonly toDisk?: boolean
}
/** What a call finds when there is no file any more that it could compare, or another one. */
const IS_OTHER: ReadonlySet<number> = new Set([
  StoreErrno.AGAIN,
  StoreErrno.ISDIR,
  StoreErrno.LOOP,
  StoreErrno.NOENT,
  StoreErrno.NXIO,
])
const areEqual = (one: Uint8Array, other: Uint8Array): boolean =>
  one.length === other.length && one.every((byte, at) => byte === other[at])
const joined = (parts: readonly Uint8Array[], length: number): Uint8Array<ArrayBuffer> => {
  const all = new Uint8Array(length)
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.length
  }
  return all
}

export class Contents {
  private lastWhole: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly files: PageFiles,
    private readonly steps: Steps,
    private readonly ways: Ways,
    private readonly saving: Saving,
  ) {}

  /**
   * The whole file, as it was in one moment, unless others write to it all the time. Nothing only when there is none: a
   * directory is `EISDIR`. What is no file for data is empty.
   */
  read(path: string, most = Infinity): Promise<Uint8Array<ArrayBuffer> | Elsewhere | undefined> {
    return this.whole(() => this.readNamed(path, most))
  }
  /** The same, but a lost volume doesn't matter, as for a program: what is in memory can still be read. */
  readAnyway(path: string, most: number): Promise<Uint8Array<ArrayBuffer> | Elsewhere | undefined> {
    return this.steps.run(() => this.inTurn(() => this.readNamed(path, most)))
  }
  private async readNamed(
    path: string,
    most: number,
  ): Promise<Uint8Array<ArrayBuffer> | Elsewhere | undefined> {
    const name = toStore(path)
    const { steps } = this
    try {
      const handle = await orMissing(steps.asOwner(name, ...steps.opens(name, OpenFlag.READ)))
      if (handle === undefined) return undefined
      return await steps.using(handle, name, () => this.readOpen(handle, name, most))
    } catch (error) {
      if (isErrno(error, Errno.ENXIO)) return new Uint8Array(0)
      throw error
    }
  }
  private async readOpen(
    handle: number,
    name: string,
    most: number,
  ): Promise<Uint8Array<ArrayBuffer> | Elsewhere | undefined> {
    for (let tries = 1; ; tries++) {
      const before = await this.steps.statOpen(handle, name)
      if (before.type === FileType.DIR) throw failure(StoreErrno.ISDIR, name)
      if (before.type !== FileType.FILE) return new Uint8Array(0)
      const bytes = this.isComputed(handle) ? await this.readComputed(handle, name) : undefined
      const size = bytes?.length ?? before.size
      if (size > most) throw new FileSizeLimitError(fromStore(name), size, most)
      if (bytes) return bytes
      if (before.aux !== 0) return before
      const all = await this.readAll(handle, name, size)
      if (tries === TRIES || isSame(before, await this.steps.statOpen(handle, name))) return all
    }
  }
  private async readAll(
    handle: number,
    name: string,
    size: number,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const { files, steps } = this
    const bytes = new Uint8Array(size)
    let at = 0
    while (at < size) {
      const part = bytes.subarray(at, at + STEP)
      const read = (): number => files.read(handle, part, at)
      const count = await steps.step(name, read)
      // Somebody has cut it off meanwhile.
      if (count === 0) return bytes.slice(0, at)
      at += count
    }
    return bytes
  }
  private isComputed(handle: number): boolean {
    const { files } = this
    return files.isComputed(files.inoOf(handle))
  }
  /** A file of `/proc` is made when somebody reads it, and says before that its size is 0. */
  private async readComputed(handle: number, name: string): Promise<Uint8Array<ArrayBuffer>> {
    let parts: Uint8Array[] = []
    const inTypeScript = (): number => {
      const { computed } = comparison(this.files)
      if (!(computed instanceof Proc)) return -StoreErrno.NOSYS
      parts = []
      for (let all = 0; ;) {
        const part = new Uint8Array(STEP)
        const count = computed.readAt(handle, part, all)
        if (count <= 0) return count < 0 ? count : all
        parts.push(part.subarray(0, count))
        all += count
      }
    }
    const inRust: InRust = (rust) => {
      const text = rust.textOf(handle)
      if (text === undefined || typeof text === "number") return text
      parts = [text]
      return text.length
    }
    const length = await this.steps.step(name, inTypeScript, ROOT, inRust)
    return joined(parts, length)
  }

  /**
   * Creates a file with its directories, or gives the one that is there new contents. That one stays the same file with the
   * same mode and owner, as with `O_TRUNC` on Linux, but it keeps what it has when memory has no room for the new contents. Up
   * to `STEP` bytes change at once. More, fewer than before, or a file that programs have mapped take several changes. Others can
   * read or write in between, and a page that goes away there leaves a part. So does a disk that turns out to be full in between:
   * the call fails, and the file has new bytes followed by old ones. No order of the changes could prevent that.
   */
  write(path: string, bytes: Uint8Array, how: HowToWrite = {}): Promise<void> {
    return this.whole(async () => {
      const name = toStore(path)
      if (how.toDisk) await this.mustKeep(name)
      const { handle, isNew } = await this.openToWrite(name, how)
      await this.steps.using(handle, name, async () => {
        if (how.toDisk) await this.mustKeepOpen(handle, name, isNew)
        if (isNew) await this.fill(handle, name, bytes)
        else await this.replace(handle, name, bytes)
      })
    })
  }
  /** The same for a file that has these contents now. `EAGAIN` when it has others, or is no file, or is not there. */
  writeIf(path: string, expected: Uint8Array, bytes: Uint8Array, toDisk = false): Promise<void> {
    return this.whole(async () => {
      const name = toStore(path)
      if (await this.isForDirectory(name)) throw failure(StoreErrno.AGAIN, name)
      if (toDisk) await this.mustKeep(name)
      const flags = OpenFlag.READ | OpenFlag.WRITE | OpenFlag.NOFOLLOW
      const { steps } = this
      const opening = steps.asOwner(name, ...steps.opens(name, flags))
      const handle = await opening.catch((error: unknown) => {
        const isOther = isErrno(error, Errno.EISDIR, Errno.ELOOP, Errno.ENOENT, Errno.ENXIO)
        throw isOther ? failure(StoreErrno.AGAIN, name) : error
      })
      await steps.using(handle, name, async () => {
        const seen = await this.seenWithRoom(handle, name, expected, bytes.length)
        if (!seen) throw failure(StoreErrno.AGAIN, name)
        if (bytes.length < seen.size) await this.shrink(handle, name, bytes, expected, seen)
        else if (bytes.length > 0) await this.replace(handle, name, bytes, seen)
      })
    })
  }
  /**
   * New contents that are shorter than those `seen`. The cut decides, so what somebody appends after it stays. A long file
   * loses its pages in steps, and after the first one it is no longer as it was seen. There a write has to decide. The other
   * steps have no condition, so they can mix with what somebody writes over the start meanwhile.
   */
  private async shrink(
    handle: number,
    name: string,
    bytes: Uint8Array,
    old: Uint8Array,
    seen: StoreStat,
  ): Promise<void> {
    const { length } = bytes
    if (seen.size <= STEP) {
      await this.cut(handle, name, length, seen)
      return this.overwrite(handle, name, bytes, length)
    }
    if (length > 0) return this.replace(handle, name, bytes, seen)
    await this.writeRange(handle, name, old, 0, 1, seen)
    await this.replace(handle, name, bytes)
  }
  private async openToWrite(
    name: string,
    how: HowToWrite,
  ): Promise<{ readonly handle: number; readonly isNew: boolean }> {
    const { steps } = this
    const { mode = NEW_FILE, exclusive = false } = how
    const flags = OpenFlag.CREAT | OpenFlag.WRITE | (exclusive ? OpenFlag.EXCL : 0)
    let isNew = false
    const open = steps.opens(name, flags, mode, (made) => void (isNew = made))
    try {
      const there = await orMissing(steps.asOwner(name, ...open))
      if (there !== undefined) return { handle: there, isNew }
      await this.ways.makeWay(name)
      const handle = await steps.asOwner(name, ...open)
      return { handle, isNew }
    } catch (error) {
      if (isErrno(error, Errno.ENXIO)) throw failure(StoreErrno.NOTSUP, name)
      const isThere = exclusive && isErrno(error, Errno.EISDIR) && (await steps.look(name, true))
      throw isThere ? failure(StoreErrno.EXIST, name) : error
    }
  }
  /** A new file gets its contents, or it goes away again. */
  private async fill(handle: number, name: string, bytes: Uint8Array): Promise<void> {
    const made = await this.steps.statOpen(handle, name)
    try {
      // Made in a directory of the system. A name that leads there leads on to the new file.
      if (made.uid === ROOT) await this.steps.giveAway(name, made)
      await this.writeRange(handle, name, bytes, 0, bytes.length)
    } catch (error) {
      await this.steps.takeAway(name, made)
      throw error
    }
  }
  /** With `seen` only when the file is still that one, and then there have to be new contents. */
  private async replace(
    handle: number,
    name: string,
    bytes: Uint8Array,
    seen?: StoreStat,
  ): Promise<void> {
    const { size, aux, type } = seen ?? (await this.steps.statOpen(handle, name))
    if (type !== FileType.FILE) throw failure(StoreErrno.NOTSUP, name)
    const { length } = bytes
    // An empty file that stays empty gets a new time.
    if (aux !== 0 || size + length === 0) await this.cut(handle, name, 0)
    const old = aux === 0 ? size : 0
    const isMapped = this.files.mayBeMapped(handle)
    // Whoever has `seen` it has done that before.
    const kept = Math.min(old, length)
    if (isMapped && !seen && kept > 0) await this.reserve(handle, name, 0, kept)
    if (length <= old || (length <= STEP && !isMapped)) {
      await this.overwrite(handle, name, bytes, length, seen)
      return this.shorten(handle, name, old, length)
    }
    // What the file grows by comes first: when that does not fit, the old contents are still there.
    try {
      await this.writeRange(handle, name, bytes, old, length, seen)
    } catch (error) {
      if (!isErrno(error, Errno.EAGAIN)) await this.takeBack(handle, name, old).catch(() => {})
      throw error
    }
    await this.overwrite(handle, name, bytes, old)
  }
  /**
   * The first `to` bytes. A mapped file has pages for them all by now. When there are few bytes, each page changes where it is, which
   * needs no other one, so nobody can take the room for the rest once a part of the old contents is gone.
   */
  private overwrite(
    handle: number,
    name: string,
    bytes: Uint8Array,
    to: number,
    seen?: StoreStat,
  ): Promise<void> {
    const most = to <= STEP && this.files.mayBeMapped(handle) ? PAGE : STEP
    return this.writeRange(handle, name, bytes, 0, to, seen, most)
  }
  /** What new contents in this place need, before one of the old bytes is gone. Answers as `FilesInRust.reserve`. */
  private reserve(
    handle: number,
    name: string,
    from: number,
    bytes: number,
    seen?: StoreStat,
  ): Promise<number> {
    const inRust: InRust = (rust) => rust.reserve(handle, from, bytes, seen)
    return this.change(handle, name, () => bytes, inRust, seen)
  }
  private async writeRange(
    handle: number,
    name: string,
    bytes: Uint8Array,
    from: number,
    to: number,
    seen?: StoreStat,
    most = STEP,
  ): Promise<void> {
    const { files } = this
    let condition = seen
    for (let at = from; at < to; condition = undefined) {
      const part = bytes.subarray(at, Math.min(to, at + most))
      const write = (): number => comparison(files).write(handle, part, at)
      const inRust: InRust = (rust) => rust.write(handle, part, at, condition)
      const count = await this.change(handle, name, write, inRust, condition)
      if (count === 0) throw failure(StoreErrno.IO, name)
      at += count
    }
  }
  private async takeBack(handle: number, name: string, length: number): Promise<void> {
    const { size } = await this.steps.statOpen(handle, name)
    await this.shorten(handle, name, size, length)
  }
  /**
   * From a file as long as `from`. The kernel takes only so many pages of a mapped one away in one change, and none when there are more.
   * Programs can change its length meanwhile. One that is short enough by then must not grow again, and what somebody appends after the
   * last cut stays.
   */
  private async shorten(handle: number, name: string, from: number, to: number): Promise<void> {
    if (from <= to) return
    if (!this.files.mayBeMapped(handle)) {
      await this.cut(handle, name, to)
      return
    }
    for (let next = Infinity; next > to;) {
      const { size } = await this.steps.statOpen(handle, name)
      if (size <= to) return
      next = Math.max(to, size - STEP)
      await this.cut(handle, name, next)
    }
  }
  private cut(handle: number, name: string, length: number, seen?: StoreStat): Promise<number> {
    const cut = (): number => this.files.truncate(handle, length)
    return this.change(handle, name, cut, (rust) => rust.truncate(handle, length, seen), seen)
  }
  /** A change of an open file. With `seen` only when it is still as it was then. */
  private async change(
    handle: number,
    name: string,
    work: () => number,
    inRust: InRust,
    seen?: StoreStat,
  ): Promise<number> {
    const { steps } = this
    if (!seen) return steps.step(name, work, ROOT, inRust)
    return must(await steps.changeOpen({ handle, seen }, work, inRust), name)
  }
  /** Takes the name of a file away when it has these contents. */
  removeIf(path: string, expected: Uint8Array): Promise<boolean> {
    return this.whole(async () => {
      const name = toStore(path)
      const { steps } = this
      if (await this.isForDirectory(name)) return false
      const there = await steps.look(name, false)
      if (there?.type !== FileType.FILE) return false
      const flags = OpenFlag.READ | OpenFlag.NOFOLLOW
      const handle = await steps.changeFile(name, ...steps.opens(name, flags))
      if (IS_OTHER.has(-handle)) return false
      if (handle < 0) throw failure(-handle, name)
      return steps.using(handle, name, async () => {
        const seen = await this.seenWith(handle, name, expected)
        if (!seen) return false
        const errno = await steps.takeAway(name, seen, { handle, seen })
        if (IS_OTHER.has(-errno)) return false
        if (errno < 0) throw failure(-errno, name)
        return true
      })
    })
  }
  /** With a slash at its end a name is no file's, whatever has it. Throws when the path leads through a file. */
  private async isForDirectory(name: string): Promise<boolean> {
    if (!name.endsWith("/")) return false
    await this.steps.look(bare(name), false)
    return true
  }
  /** What the open file is, when it has these contents. */
  private async seenWith(
    handle: number,
    name: string,
    expected: Uint8Array,
  ): Promise<StoreStat | undefined> {
    const seen = await this.steps.statOpen(handle, name)
    const canBe = seen.type === FileType.FILE && seen.aux === 0 && seen.size === expected.length
    if (!canBe || this.isComputed(handle)) return undefined
    return areEqual(await this.readAll(handle, name, seen.size), expected) ? seen : undefined
  }
  /** The same before `length` bytes come in the place of these. Then a mapped file has room for them. */
  private async seenWithRoom(
    handle: number,
    name: string,
    expected: Uint8Array,
    length: number,
  ): Promise<StoreStat | undefined> {
    const seen = await this.seenWith(handle, name, expected)
    if (!seen || length === 0 || !this.files.mayBeMapped(handle)) return seen
    const to = Math.min(expected.length, length)
    let now = seen
    for (let at = 0; at < to;) {
      at += await this.reserve(handle, name, at, to - at, now)
      // Its time is another one now. A file that somebody has cut must not grow again.
      now = await this.steps.statOpen(handle, name)
      if (now.size !== seen.size) return undefined
    }
    // Somebody may have come in between.
    return this.seenWith(handle, name, expected)
  }
  /** `ENOTSUP` for an open file that would be lost with the page. A link can lead there. */
  private async mustKeepOpen(handle: number, name: string, isNew: boolean): Promise<void> {
    const own = await this.steps.statOpen(handle, name)
    if (this.saving.keeps(own.volume)) return
    if (isNew) await this.steps.takeAway(name, own)
    throw failure(StoreErrno.NOTSUP, name)
  }
  /** `ENOTSUP` when what gets this name would be lost with the page. */
  private async mustKeep(name: string): Promise<void> {
    let there = await this.steps.look(name, true)
    for (let at = name; !there && at !== "/";) {
      at = above(at)
      there = await this.steps.look(at, true)
    }
    if (!there || !this.saving.keeps(there.volume)) throw failure(StoreErrno.NOTSUP, name)
  }
  private whole<T>(work: () => Promise<T>): Promise<T> {
    return this.steps.admit(() => this.inTurn(work))
  }
  /** Calls with whole contents come one after another, so none sees or mixes with a part of what another one writes. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.lastWhole.then(work)
    this.lastWhole = turn.catch(() => {})
    return turn
  }
}
