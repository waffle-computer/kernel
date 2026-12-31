/**
 * Locks on files that the page has open, the same ones that programs take with `flock` and `fcntl`. A process of the page has these
 * files, see `holder.ts`. All folders of a runtime have one together, so no lock of the page is in the way of another one of its own.
 */
import { Errno } from "../../../../vfs/errno.ts"
import { Whence } from "../../../abi/wire.ts"
import type { PageOwner } from "../../../core/page-in-rust.ts"
import { inTypeScript } from "../page-in-typescript.ts"
import { LockKind, LockMode, NO_END } from "../../../tables/file-locks.ts"
import { OpenFlag } from "../../../tables/files.ts"
import type { PageFiles } from "../../page-files.ts"
import { bad, failure, type Holder, type Watching } from "./holder.ts"
import { HolderInRust } from "./holder-in-rust.ts"
import { HolderInTypeScript } from "./holder-in-typescript.ts"
import type { OpenedFile } from "./opened.ts"

export interface LockOrder {
  readonly kind: LockKind
  readonly mode: LockMode
  /** From there on `length` bytes, or those before it when that is below zero. 0 goes on to the end, wherever that will be. */
  readonly whence: Whence
  readonly start: bigint
  readonly length: bigint
  /** Until nobody else has a lock in the way. */
  readonly mayWait: boolean
  /** The caller no longer wants the lock. */
  readonly signal?: AbortSignal
  /** The caller has closed the file. */
  readonly closed: AbortSignal
}
type Range = readonly [start: number, end: number]

const EVERYTHING: Range = [0, NO_END]

/** The first and the last byte. */
function rangeOf(base: number, { start, length }: LockOrder): Range {
  const near = BigInt(base) + start
  const isBefore = length < 0n
  const first = isBefore ? near + length : near
  const last = (isBefore ? near : near + length) - 1n
  if (first < 0n) throw bad(Errno.EINVAL, "The range begins before the file")
  if (first > NO_END || last > NO_END) throw bad(Errno.EOVERFLOW, "No file is that long")
  return [Number(first), length === 0n ? NO_END : Number(last)]
}
/** A file has to be open for what its lock is about. Dropping one is always fine, and so is any lock on the file as a whole. */
function mustBeOpenFor({ kind, mode }: LockOrder, flags: number): void {
  const wanted = mode === LockMode.READ ? OpenFlag.READ : OpenFlag.WRITE
  const isAny = kind === LockKind.FLOCK || mode === LockMode.NONE
  const isOpen = isAny ? (flags & OpenFlag.PATH) === 0 : (flags & wanted) !== 0
  if (!isOpen) throw bad(Errno.EBADF, "The file is not open for such a lock")
}

export class FileLocks {
  private holder: Promise<Holder> | undefined
  private hasRanges = false
  private isOver = false

  constructor(
    private readonly kernel: PageOwner,
    private readonly files: PageFiles,
    private readonly notices: Watching,
  ) {}
  /** The process that has to open a file which may get locks. Nothing with the core in TypeScript: there it gets the file later. */
  async process(): Promise<number | undefined> {
    return this.files.inRust && (await this.start()).slot
  }
  /** Nobody waits any longer, and no later call does. Locks stay until their files are closed. */
  interrupt(): void {
    this.isOver = true
    void this.running().then((holder) => holder?.goOn())
  }
  /** After all files are closed. */
  async stop(): Promise<void> {
    await (await this.running())?.stop()
  }
  private async running(): Promise<Holder | undefined> {
    return this.holder?.catch(() => undefined)
  }

  /** Takes, changes or drops a lock. */
  async change(file: OpenedFile, order: LockOrder): Promise<void> {
    mustBeOpenFor(order, file.flags)
    const { closed, signal } = order
    const holder = await this.start()
    const goOn = (): void => holder.goOn()
    closed.addEventListener("abort", goOn)
    signal?.addEventListener("abort", goOn)
    try {
      await this.changeWith(holder, file, order)
    } finally {
      closed.removeEventListener("abort", goOn)
      signal?.removeEventListener("abort", goOn)
    }
  }
  private async changeWith(holder: Holder, file: OpenedFile, order: LockOrder): Promise<void> {
    const { closed, kind, mayWait, mode, signal, whence } = order
    const { handle } = file
    const { files } = this
    // As on Linux, it stays the same while the call waits, whatever happens to the position and the end of the file.
    let base = 0
    if (kind !== LockKind.FLOCK && whence !== Whence.SET) {
      const look = (): number => files.seekBase(handle, whence)
      base = files.inRust ? await files.patient(look) : look()
      if (base < 0) throw failure(-base)
    }
    const [start, end] = kind === LockKind.FLOCK ? EVERYTHING : rangeOf(base, order)
    if (kind === LockKind.PROCESS) this.hasRanges = true
    const mustBeWanted = (): void => {
      if (closed.aborted) throw bad(Errno.EBADF, "The file is closed")
      if (signal?.aborted) throw bad(Errno.EINTR, "Nobody wants the lock any more")
    }
    const mustGoOn = (): void => {
      mustBeWanted()
      if (this.isOver) throw bad(Errno.EINTR, "The runtime ends")
    }
    const fd = await holder.descriptorOf(file)
    const wanted = { kind, inode: files.inoOf(handle), mode, start, end, mayWait }
    try {
      const errno = await holder.change(fd, wanted, { lock: mustBeWanted, wait: mustGoOn })
      if (errno < 0) throw failure(-errno)
    } catch (error) {
      await holder.giveUp()
      throw error
    }
  }
  /** Somebody closes a file, whether it has locks or not. */
  async closing(file: OpenedFile): Promise<void> {
    if (!this.hasRanges) return
    const holder = await this.running()
    await holder?.dropRanges(this.files.inoOf(file.handle))
  }

  private start(): Promise<Holder> {
    if (this.holder) return this.holder
    const { files, kernel, notices } = this
    const { inRust } = files
    const start = inRust
      ? HolderInRust.start({ files, kernel }, inRust, notices)
      : HolderInTypeScript.start({ files, kernel: inTypeScript(kernel) }, notices)
    this.holder = start
    // The next lock may find room.
    start.catch(() => (this.holder = undefined))
    return start
  }
}
