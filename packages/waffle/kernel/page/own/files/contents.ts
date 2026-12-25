/** Whole files: reading and writing them, and changes that ask for the contents first. */
import { Errno } from "../../../../vfs/errno.ts"
import { FileSizeLimitError } from "../../types/files.ts"
import {
  type Files,
  FileType,
  newStat,
  OpenFlag,
  Proc,
  ROOT_INO,
  StoreErrno,
  type StoreStat,
  Time,
} from "../../../core.ts"
import { above, bare, fromStore, toStore } from "./paths.ts"
import { isSameFile, ROOT } from "./rights.ts"
import type { Saving } from "./saving.ts"
import { failure, isErrno, must, orMissing, type Steps } from "./steps.ts"
import type { Tree } from "./tree.ts"

/** So much is read or written in one go, so that others get the lock in between. The store changes so much at once, or nothing. */
const STEP = 256 * 1024
const NEW_FILE = 0o644
/** Somebody who changes a file all the time cannot keep the page busy forever. */
const TRIES = 3

/** Contents that are not in the store. `source` says which they are. */
export interface Elsewhere {
  readonly source: Int32Array
}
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
])
/** Whether it is the same file with the same contents. No other change of a volume has the same time. */
const isSame = (one: StoreStat, other: StoreStat): boolean =>
  isSameFile(one, other) &&
  one.size === other.size &&
  one.times[Time.CONTENTS] === other.times[Time.CONTENTS] &&
  one.times[Time.CONTENTS + 1] === other.times[Time.CONTENTS + 1]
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
    private readonly files: Files,
    private readonly steps: Steps,
    private readonly tree: Tree,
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
    const open = (): number => this.files.open(ROOT_INO, name, OpenFlag.READ, 0)
    const handle = await orMissing(this.steps.asOwner(name, open))
    if (handle === undefined) return undefined
    return this.steps.using(handle, name, () => this.readOpen(handle, name, most))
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
      const isComputed = this.files.paths.isComputed(before.row)
      const bytes = isComputed ? await this.readComputed(handle, name) : undefined
      const size = bytes?.length ?? before.size
      if (size > most) throw new FileSizeLimitError(fromStore(name), size, most)
      if (bytes) return bytes
      if (before.aux !== 0) return { source: before.source }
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
      const count = await steps.step(name, () => files.read(handle, part, at))
      // Somebody has cut it off meanwhile.
      if (count === 0) return bytes.slice(0, at)
      at += count
    }
    return bytes
  }
  /** A file of `/proc` is made when somebody reads it, and says before that its size is 0. */
  private async readComputed(handle: number, name: string): Promise<Uint8Array<ArrayBuffer>> {
    const { computed } = this.files
    if (!(computed instanceof Proc)) throw failure(StoreErrno.NOSYS, name)
    let parts: Uint8Array[] = []
    const length = await this.steps.step(name, () => {
      parts = []
      for (let all = 0; ;) {
        const part = new Uint8Array(STEP)
        const count = computed.readAt(handle, part, all)
        if (count <= 0) return count < 0 ? count : all
        parts.push(part.subarray(0, count))
        all += count
      }
    })
    return joined(parts, length)
  }

  /**
   * Creates a file with its directories, or gives the one that is there new contents. That one stays the same file with the
   * same mode and owner, as with `O_TRUNC` on Linux, but it keeps what it has when there is no room for the new contents. Up
   * to `STEP` bytes change at once. More, or fewer than before, take several changes. Others can read or write in between, and
   * a page that goes away there leaves a part.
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
      const flags = OpenFlag.WRITE | OpenFlag.NOFOLLOW
      const open = (): number => {
        const handle = this.files.open(ROOT_INO, name, flags, 0)
        return IS_OTHER.has(-handle) ? -StoreErrno.AGAIN : handle
      }
      const handle = await this.steps.asOwner(name, open)
      await this.steps.using(handle, name, async () => {
        const seen = await this.seenWith(handle, name, expected)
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
    const { files } = this
    const { length } = bytes
    if (seen.size <= STEP) {
      const cut = (): number => files.truncate(handle, length)
      await this.change(handle, name, cut, seen)
      return this.writeRange(handle, name, bytes, 0, length)
    }
    if (length > 0) return this.replace(handle, name, bytes, seen)
    await this.writeRange(handle, name, old, 0, 1, seen)
    await this.replace(handle, name, bytes)
  }
  private async openToWrite(
    name: string,
    how: HowToWrite,
  ): Promise<{ readonly handle: number; readonly isNew: boolean }> {
    const { files } = this
    const { mode = NEW_FILE, exclusive = false } = how
    const flags = OpenFlag.CREAT | OpenFlag.WRITE | (exclusive ? OpenFlag.EXCL : 0)
    let isNew = false
    const open = (): number => {
      const handle = files.open(ROOT_INO, name, flags, mode)
      isNew = files.created
      return handle
    }
    try {
      const there = await orMissing(this.steps.asOwner(name, open))
      if (there !== undefined) return { handle: there, isNew }
      await this.tree.makeWay(name)
      const handle = await this.steps.asOwner(name, open)
      return { handle, isNew }
    } catch (error) {
      const isThere =
        exclusive && isErrno(error, Errno.EISDIR) && (await this.steps.look(name, true))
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
      await this.takeBack(name, made)
      throw error
    }
  }
  private async takeBack(name: string, made: StoreStat): Promise<void> {
    const { files, steps } = this
    await steps.inOneHold(
      () => steps.rights.toTake(name, made),
      () => files.unlink(ROOT_INO, name),
    )
  }
  /** With `seen` only when the file is still that one, and then there have to be new contents. */
  private async replace(
    handle: number,
    name: string,
    bytes: Uint8Array,
    seen?: StoreStat,
  ): Promise<void> {
    const { files, steps } = this
    const { size, aux, type } = seen ?? (await steps.statOpen(handle, name))
    if (type !== FileType.FILE) throw failure(StoreErrno.NOTSUP, name)
    const cut = (length: number): number => files.truncate(handle, length)
    const { length } = bytes
    if (length === 0 || aux !== 0) await steps.step(name, () => cut(0))
    const old = aux === 0 ? size : 0
    if (length <= STEP || length <= old) {
      await this.writeRange(handle, name, bytes, 0, length, seen)
      if (old > length) await steps.step(name, () => cut(length))
      return
    }
    // What the file grows by comes first: when that does not fit, the old contents are still there.
    try {
      await this.writeRange(handle, name, bytes, old, length, seen)
    } catch (error) {
      if (!isErrno(error, Errno.EAGAIN)) await steps.attempt(() => cut(old))
      throw error
    }
    await this.writeRange(handle, name, bytes, 0, old)
  }
  private async writeRange(
    handle: number,
    name: string,
    bytes: Uint8Array,
    from: number,
    to: number,
    seen?: StoreStat,
  ): Promise<void> {
    const { files } = this
    let condition = seen
    for (let at = from; at < to; condition = undefined) {
      const part = bytes.subarray(at, Math.min(to, at + STEP))
      const write = (): number => files.write(handle, part, at)
      at += await this.change(handle, name, write, condition)
    }
  }
  /** A change of an open file. With `seen` only when it is still as it was then. */
  private async change(
    handle: number,
    name: string,
    work: () => number,
    seen?: StoreStat,
  ): Promise<number> {
    const { steps } = this
    if (!seen) return steps.step(name, work)
    return must(await steps.inOneHold(() => this.isStill(handle, seen), work), name)
  }
  /** For `inOneHold`: `ROOT`, or an errno when an open file is no longer as it was `seen`. */
  private isStill(handle: number, seen: StoreStat): number {
    const now = newStat()
    const errno = this.files.fstat(handle, now)
    if (errno < 0) return errno
    return isSame(seen, now) ? ROOT : -StoreErrno.AGAIN
  }
  /** Takes the name of a file away when it has these contents. */
  removeIf(path: string, expected: Uint8Array): Promise<boolean> {
    return this.whole(async () => {
      const name = toStore(path)
      const { files, steps } = this
      if (await this.isForDirectory(name)) return false
      const there = await steps.look(name, false)
      if (there?.type !== FileType.FILE) return false
      const flags = OpenFlag.READ | OpenFlag.NOFOLLOW
      const handle = await steps.changeFile(name, () => files.open(ROOT_INO, name, flags, 0))
      if (IS_OTHER.has(-handle)) return false
      if (handle < 0) throw failure(-handle, name)
      return steps.using(handle, name, async () => {
        const seen = await this.seenWith(handle, name, expected)
        if (!seen) return false
        const look = (): number => {
          const errno = this.isStill(handle, seen)
          return errno < 0 ? errno : steps.rights.toTake(name, seen)
        }
        const errno = await steps.inOneHold(look, () => files.unlink(ROOT_INO, name))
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
    if (!canBe || this.files.paths.isComputed(seen.row)) return undefined
    return areEqual(await this.readAll(handle, name, seen.size), expected) ? seen : undefined
  }
  /** `ENOTSUP` for an open file that would be lost with the page. A link can lead there. */
  private async mustKeepOpen(handle: number, name: string, isNew: boolean): Promise<void> {
    const own = await this.steps.statOpen(handle, name)
    if (this.saving.keeps(own.volume)) return
    if (isNew) await this.takeBack(name, own)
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
