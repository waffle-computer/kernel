/** An open file below a folder: bytes at a position that its duplicates share, as with `dup`. */
import { inTypeScript } from "../files-in-typescript.ts"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { Whence } from "../../../abi/wire.ts"
import { ActsAs } from "../../../core.ts"
import {
  FileType,
  OpenFlag,
  Errno as StoreErrno,
  type Stat as StoreStat,
} from "../../../tables/files.ts"
import type { PageFiles } from "../../page-files.ts"
import type { Saving } from "../files/saving.ts"
import { failure, type Steps } from "../files/steps.ts"
import {
  type Change,
  type ChangeInRust,
  type Folder,
  isDirectory,
  type Look,
  UMASK,
} from "./folder.ts"
import type { Entry } from "./versions.ts"
import { End } from "./walk.ts"
import type { Walker } from "./walker.ts"
import { ownBytes } from "../../../../core/own-bytes.ts"

/** So much is read or written in one go, so that others get the lock in between. */
const STEP = 256 * 1024
const Mode = { CREATED: 0o777, REST: 0o7000 } as const

export interface OpenOrder {
  /** Of `OpenFlag`, for a file that is there. */
  readonly flags: number
  /** For a file that is not there. Without it, that is an error. */
  readonly mode?: number
  readonly mustBeNew: boolean
  readonly follow: boolean
  readonly empty: boolean
}
export interface Opening extends Entry {
  readonly handle: number
}
/** The bytes of a file that the system image has, by what stands for them in the store. */
export type ImageBytes = (source: Int32Array) => Uint8Array

const has = (flags: number, wanted: number): boolean => (flags & wanted) !== 0

/** Why the page cannot open what a path led to, or for whom it does. */
function admitted(order: OpenOrder): Look {
  const { flags, mode, mustBeNew } = order
  const isPathOnly = has(flags, OpenFlag.PATH)
  return (walk) => {
    const { found, hasSlash, isThere, user } = walk
    if (!isThere && mode === undefined) return -StoreErrno.NOENT
    if (!isThere && hasSlash) return -StoreErrno.ISDIR
    if (!isThere) return has(flags, OpenFlag.DIRECTORY) ? -StoreErrno.NOTDIR : user
    if (mode !== undefined && mustBeNew) return -StoreErrno.EXIST
    if (found.type === FileType.LINK && !isPathOnly) return -StoreErrno.LOOP
    if (isDirectory(walk)) return mode === undefined ? user : -StoreErrno.ISDIR
    if (hasSlash) return -StoreErrno.NOTDIR
    // The other end of a pipe or socket is a program, and the page has streams for those.
    if (found.type !== FileType.FILE && !isPathOnly) return -StoreErrno.NOTSUP
    return walk.owner()
  }
}

/** Opens what a path names, or makes a file. Whoever calls closes the handle. With Rust, process `slot` has it, if one is said. */
export async function openIn(
  folder: Folder,
  path: string,
  order: OpenOrder,
  slot?: number,
): Promise<Opening> {
  const { files, steps } = folder
  const { flags, mode = 0, mustBeNew, follow, empty } = order
  const bits = mode & ~UMASK
  let isNew = false
  let entry: Entry = { directoryIno: 0, name: "" }
  /** What it is, and with which flags it opens. */
  const plan = ({ directoryIno, isThere, name }: Walker): number => {
    isNew = !isThere
    entry = { directoryIno, name }
    return flags | OpenFlag.NOFOLLOW | (isNew ? OpenFlag.CREAT | OpenFlag.EXCL : 0)
  }
  const open: Change = (walk) =>
    inTypeScript(files).open(walk.directory, walk.step, plan(walk), bits & Mode.CREATED)
  const inRust: ChangeInRust = (rust, walk) =>
    walk.again((name, asked) =>
      rust.open(name, plan(walk), bits, { acts: ActsAs.File, ...asked }, slot),
    )
  const end = follow && !mustBeNew ? End.FILE : End.ITSELF
  const handle = await folder.at(path, end, admitted(order), open, inRust)
  // Rust gives a new file all of them.
  const isBare = isNew && has(bits, Mode.REST) && !files.inRust
  try {
    if (isBare) await steps.step(path, () => inTypeScript(files).chmodOpen(handle, bits))
    if (!isNew && empty) await steps.step(path, () => files.truncate(handle, 0))
  } catch (error) {
    await steps.attempt(() => files.close(handle))
    throw error
  }
  return { ...entry, handle }
}

const badFile = (why: string): VfsErrnoError => new VfsErrnoError(Errno.EBADF, why)
/** A place in a file. Those that no file can have are refused, so that none turns into another number. */
function placeOf(offset: bigint): number {
  if (offset < 0n || offset > Number.MAX_SAFE_INTEGER)
    throw new VfsErrnoError(Errno.EINVAL, `No place in a file: ${offset}`)
  return Number(offset)
}

export interface OpenedParts {
  readonly steps: Steps
  readonly saving: Saving
  readonly imageBytes: ImageBytes
  /**
   * Puts the contents of a file into the store. False when they are there or in the image. After true the file has them or awaits
   * others, as that of a program does once it is loaded. Throws when the page can't get them.
   */
  readonly bringContents: (stat: StoreStat, name: string) => Promise<boolean>
}
/** What all duplicates share. The last one that is closed closes it. */
export class OpenedFile {
  private readonly files: PageFiles
  private readonly steps: Steps
  private holders = 1
  private finish = (): Promise<unknown> => this.step(() => this.files.close(this.handle))
  /** Calls that use the position come one after another. */
  private lastTurn: Promise<unknown> = Promise.resolve()
  /** The same for the steps of all calls. One that waits for a mapped part lets those of other files come first, but none of this. */
  private lastStep: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly parts: OpenedParts,
    readonly handle: number,
    private readonly path: string,
    readonly flags: number,
    /** Every write is on the disk when it is done. */
    private readonly isSaved: boolean,
  ) {
    this.steps = parts.steps
    this.files = parts.steps.files
  }

  share(): this {
    this.holders++
    return this
  }
  async close(): Promise<void> {
    if (--this.holders === 0) await this.finish()
  }
  /** Somebody else has the handle now, and closes it this way. */
  closeWith(finish: () => Promise<unknown>): void {
    this.finish = finish
  }
  /** A call holds the file too. Otherwise its next step could work on another file, which has the handle by then. */
  async during<T>(work: () => Promise<T>): Promise<T> {
    this.share()
    try {
      return await work()
    } finally {
      await this.close()
    }
  }
  /** The same for a call that uses the position. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    return this.during(() => {
      const turn = this.lastTurn.then(work)
      this.lastTurn = turn.catch(() => {})
      return turn
    })
  }
  /** For one that is open to read or write. The page can't wait for contents that somebody else brings. */
  mustHaveContents(): Promise<void> {
    return this.during(async () => {
      while (await this.parts.bringContents(await this.look(), this.path));
    })
  }
  stat(): Promise<StoreStat> {
    return this.during(() => this.look())
  }
  private look(): Promise<StoreStat> {
    return this.inOrder(() => this.steps.statOpen(this.handle, this.path))
  }

  /** Fills `into`, unless the file ends before that. Answers how many bytes there were. */
  read(into: Uint8Array, offset?: bigint): Promise<number> {
    this.mustHave(OpenFlag.READ)
    if (offset === undefined) return this.inTurn(() => this.readFrom(into))
    const place = placeOf(offset)
    return this.during(() => this.readFrom(into, place))
  }
  private async readFrom(into: Uint8Array, from?: number): Promise<number> {
    for (let done = 0; ;) {
      const part = into.subarray(done, done + STEP)
      const place = from === undefined ? undefined : from + done
      const count = part.length === 0 ? 0 : await this.step(() => this.readOnce(part, place))
      if (count === 0) return done
      done += count
    }
  }
  private readOnce(into: Uint8Array, place?: number): number {
    const { files, handle } = this
    const source = files.sourceOfOpen(handle)
    if (typeof source === "number") return source
    // Nobody else has this open file, so its position moves only here.
    if (!source)
      return place === undefined
        ? files.readNext(handle, into, false)
        : files.read(handle, into, place)
    const from = place ?? files.seek(handle, 0, Whence.CUR, false)
    if (from < 0) return from
    const bytes = this.parts.imageBytes(source).subarray(from, from + into.length)
    into.set(bytes)
    if (place === undefined) {
      const moved = files.seek(handle, from + bytes.length, Whence.SET, false)
      if (moved < 0) return moved
    }
    return bytes.length
  }

  /** Writes all of it, or as much as there is room for. An error means that nothing was written. */
  write(bytes: Uint8Array, offset?: bigint): Promise<number> {
    this.mustHave(OpenFlag.WRITE)
    const own = ownBytes(bytes)
    if (offset === undefined) return this.inTurn(() => this.writeFrom(own))
    const place = placeOf(offset)
    return this.during(() => this.writeFrom(own, place))
  }
  private async writeFrom(bytes: Uint8Array, from?: number): Promise<number> {
    let done = 0
    if (bytes.length > 0) await this.bringContents()
    while (done < bytes.length) {
      const part = bytes.subarray(done, done + STEP)
      const place = from === undefined ? undefined : from + done
      const count = await this.attempt(() => this.files.writeNext(this.handle, part, place))
      if (count <= 0 && done === 0) throw failure(-count || StoreErrno.IO, this.path)
      if (count <= 0) break
      done += count
    }
    if (this.isSaved) await this.save()
    return done
  }
  /** Before a part of a file changes, all of it has to be in the store. */
  private async bringContents(): Promise<void> {
    do await this.step(() => this.bringStep())
    while (this.files.isElsewhere(this.files.inoOf(this.handle)))
  }
  private bringStep(): number {
    const { files, handle } = this
    const source = files.sourceOfOpen(handle)
    if (typeof source === "number") return source
    if (!source) return 0
    return files.fillContents(files.inoOf(handle), source, this.parts.imageBytes(source))
  }

  seek(offset: bigint, whence: number): Promise<bigint> {
    if (offset < Number.MIN_SAFE_INTEGER || offset > Number.MAX_SAFE_INTEGER)
      throw new VfsErrnoError(Errno.EINVAL, `No place in a file: ${offset}`)
    const move = (): number => this.files.seek(this.handle, Number(offset), whence, false)
    return this.inTurn(async () => BigInt(await this.step(move)))
  }
  truncate(size: bigint): Promise<void> {
    this.mustHave(OpenFlag.WRITE)
    const length = placeOf(size)
    return this.during(async () => {
      if (length > 0) await this.bringContents()
      await this.step(() => this.files.truncate(this.handle, length))
      if (this.isSaved) await this.save()
    })
  }
  private async save(): Promise<void> {
    await this.parts.saving.sync()
  }

  private mustHave(flag: number): void {
    if (!has(this.flags, flag)) throw badFile("Not open for that")
  }
  private step(work: () => number): Promise<number> {
    return this.inOrder(() => this.steps.step(this.path, work))
  }
  /** One step about this file, after those that others have begun. Below zero its answer is an errno. */
  attempt(work: () => number): Promise<number> {
    return this.inOrder(() => this.steps.attempt(work))
  }
  private inOrder<T>(work: () => Promise<T>): Promise<T> {
    const step = this.lastStep.then(work)
    this.lastStep = step.catch(() => {})
    return step
  }
}
