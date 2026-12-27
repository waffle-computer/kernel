/**
 * Locks on files that the page has open, the same ones that programs take with `flock` and `fcntl`. The kernel gives locks
 * to descriptors and lets processes wait for them, so the first lock makes a process that has the page's locked files. A
 * file goes to it with its first lock, and closing the descriptor drops its locks, as it does for programs.
 */
import { type ErrnoCode, Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import type { Whence } from "../../../abi/wire.ts"
import {
  Access,
  Errno as KernelErrno,
  FILE_ACCESS,
  FileKind,
  type Kernel,
  LockErrno,
  LockKind,
  LockMode,
  type LocksInRust,
  LockTaken,
  NO_END,
  NONE,
  OpenFlag,
  P,
  PROC_BASE,
  type RangeRequest,
  type UnderLock,
  WOULD_BLOCK,
} from "../../../core.ts"
import { addedTo } from "../../../core-install.ts"
import type { PageFiles } from "../../page-files.ts"
import { canceled } from "../last-calls.ts"
import type { Notices } from "../notices.ts"
import type { OpenedFile } from "./opened.ts"

const FAILURES: ReadonlyMap<number, readonly [ErrnoCode, string]> = new Map<
  number,
  readonly [ErrnoCode, string]
>([
  [LockErrno.AGAIN, [Errno.EAGAIN, "Somebody else has a lock there"]],
  [LockErrno.DEADLK, [Errno.EDEADLK, "Its owner waits for a lock of the page"]],
  [LockErrno.NOLCK, [Errno.ENOLCK, "The system has no room for more locks"]],
  [KernelErrno.MFILE, [Errno.EMFILE, "The page has too many files with locks"]],
  [KernelErrno.NFILE, [Errno.ENFILE, "Too many open files in the system"]],
])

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
const bad = (errno: ErrnoCode, why: string): VfsErrnoError => new VfsErrnoError(errno, why)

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

/** What the holder works on. */
interface Tables {
  readonly kernel: Kernel
  readonly files: PageFiles
  /** Nothing in a system whose core is in TypeScript. */
  readonly inRust: LocksInRust | undefined
}
/**
 * Makes one change of the kernel's tables as soon as nobody else has their lock. A Worker may keep that for good, so a runtime
 * that ends waits for it no longer than for its files. Nothing when that was too long.
 */
function whenTaken<T>(
  { kernel, files }: Tables,
  work: UnderLock<T>,
): Promise<{ readonly answer: T } | undefined> {
  const isTooLate = files.lastCalls.waiting(files.w)
  return kernel.whenTaken(
    () => ({ answer: work() }),
    undefined,
    () => isTooLate(false),
  )
}
/** The same for a caller who needs the answer. */
async function changeTables<T>(tables: Tables, work: UnderLock<T>): Promise<T> {
  const done = await whenTaken(tables, work)
  if (!done) throw canceled()
  return done.answer
}

/**
 * Makes a change in Rust, which takes the lock of the tables by itself. Nothing when TypeScript has to make it, and also when
 * somebody has kept the lock for too long: then TypeScript finds out the same.
 */
async function madeInRust<T>(
  { files, inRust, kernel }: Tables,
  make: (locks: LocksInRust) => T | undefined,
): Promise<T | undefined> {
  if (!inRust) return undefined
  const isTooLate = files.lastCalls.waiting(files.w)
  const attempt = (): { readonly made: T | undefined } | undefined => {
    try {
      return { made: make(inRust) }
    } catch (error) {
      if (!(error instanceof LockTaken)) throw error
    }
    return isTooLate(false) ? { made: undefined } : undefined
  }
  const { made } = attempt() ?? (await kernel.mutex.again(attempt))
  return made
}

/** The process that has the files. */
class Holder {
  private waiting: (() => void)[] = []
  private readonly wakeAt: number
  private readonly leave: () => void

  private constructor(
    private readonly tables: Tables,
    private readonly slot: number,
    notices: Watching,
  ) {
    this.wakeAt = PROC_BASE + slot * P.WORDS + P.Wake
    this.leave = notices.watch(this.wakeAt, () => this.goOn())
  }
  static async start(tables: Tables, notices: Watching): Promise<Holder> {
    const { kernel } = tables
    const slot = await changeTables(tables, () => kernel.createHost(kernel.worker))
    if (slot < 0) throw bad(Errno.ENOLCK, "The system has no room for one more process")
    return new Holder(tables, slot, notices)
  }
  async stop(): Promise<void> {
    const { slot, tables } = this
    this.leave()
    // When somebody keeps the lock, the system ends without this too.
    await whenTaken(tables, () => tables.kernel.end(slot, 0))
  }

  /** The descriptor that has this handle of the store from now on. */
  take(handle: number, flags: number): Promise<number> {
    const { slot, tables } = this
    const { kernel } = tables
    const reads = flags & OpenFlag.READ ? Access.Read : 0
    const writes = flags & OpenFlag.WRITE ? Access.Write : 0
    return changeTables(tables, () => {
      // What kind of file it is matters only to programs, and none has it.
      const file = kernel.newFile(FileKind.Regular, handle, (reads | writes) << FILE_ACCESS, slot)
      const fd = file === NONE ? -KernelErrno.NFILE : kernel.bind(slot, 0, file, 0)
      // After an error, nothing of this has happened.
      if (fd < 0) throw failure(-fd)
      return fd
    })
  }
  async close(fd: number): Promise<void> {
    const { slot, tables } = this
    const errno = await madeInRust(tables, (inRust) => inRust.close(slot, fd))
    if (errno === undefined) await changeTables(tables, () => tables.kernel.close(slot, fd))
  }
  /** As when a process closes a descriptor of a file: that ends its locks on ranges of it. */
  async dropRanges(inode: number): Promise<void> {
    const { slot, tables } = this
    if (await madeInRust(tables, (inRust) => inRust.unlockRanges(slot, inode))) return
    const { kernel } = tables
    const { locks } = addedTo(kernel)
    await changeTables(tables, () => kernel.update(() => locks.descriptorClosed(slot, NONE, inode)))
  }

  /** Takes, changes or drops a lock, once it no longer has to wait for that. `may` says whether to go on. */
  async change(fd: number, request: Wanted, may: May): Promise<number> {
    const { kernel } = this.tables
    const { wakeAt } = this
    for (;;) {
      const seen = Atomics.load(kernel.words, wakeAt)
      const result = await this.tryToChange(fd, request, may)
      if (result !== WOULD_BLOCK) return result
      may.wait()
      if (Atomics.load(kernel.words, wakeAt) === seen)
        await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
  }
  private async tryToChange(
    fd: number,
    { mayWait, ...request }: Wanted,
    may: May,
  ): Promise<number> {
    const { slot, tables } = this
    const { kernel } = tables
    const made = await madeInRust(tables, (inRust) =>
      may.isWanted() ? inRust.change(slot, fd, request, mayWait) : undefined,
    )
    if (made !== undefined) return made
    return changeTables(tables, () => {
      may.lock()
      return addedTo(kernel).locks.change(slot, kernel.file(slot, fd), request, mayWait)
    })
  }
  /** Everybody who waits looks again. */
  goOn(): void {
    for (const go of this.waiting.splice(0)) go()
  }
  /** The page is in nobody's way as one who waits. Those of its calls that still do say so again when they look the next time. */
  async giveUp(): Promise<void> {
    const { slot, tables } = this
    if (await madeInRust(tables, (inRust) => inRust.giveUp(slot))) return
    const { locks } = addedTo(tables.kernel)
    await whenTaken(tables, () => locks.giveUp(slot))
  }
}
interface Wanted extends RangeRequest {
  readonly inode: number
  readonly mayWait: boolean
}
interface May {
  readonly isWanted: () => boolean
  /** These throw when the caller should not do that any more. */
  readonly lock: () => void
  readonly wait: () => void
}

function failure(errno: number): VfsErrnoError {
  const [code, why] = FAILURES.get(errno) ?? [Errno.EIO, `Unknown error ${errno} of the kernel`]
  return bad(code, why)
}

/** The part of `Notices` that this needs. */
type Watching = Pick<Notices, "watch">

export class FileLocks {
  private holder: Promise<Holder> | undefined
  /** The files that the holder has. */
  private readonly descriptors = new WeakMap<OpenedFile, Promise<number>>()
  private hasRanges = false
  private isOver = false

  constructor(
    private readonly kernel: Kernel,
    private readonly files: PageFiles,
    private readonly notices: Watching,
    private readonly inRust?: LocksInRust,
  ) {}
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
    const [start, end] =
      kind === LockKind.FLOCK ? EVERYTHING : rangeOf(files.seekBase(handle, whence), order)
    if (kind === LockKind.PROCESS) this.hasRanges = true
    const isWanted = (): boolean => !closed.aborted && !signal?.aborted
    const mustBeWanted = (): void => {
      if (closed.aborted) throw bad(Errno.EBADF, "The file is closed")
      if (signal?.aborted) throw bad(Errno.EINTR, "Nobody wants the lock any more")
    }
    const mustGoOn = (): void => {
      mustBeWanted()
      if (this.isOver) throw bad(Errno.EINTR, "The runtime ends")
    }
    const fd = await this.descriptorOf(file, holder)
    const wanted = { kind, inode: files.inoOf(handle), mode, start, end, mayWait }
    try {
      const may = { isWanted, lock: mustBeWanted, wait: mustGoOn }
      const errno = await holder.change(fd, wanted, may)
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
    const { files, inRust, kernel, notices } = this
    const start = (this.holder ??= Holder.start({ files, inRust, kernel }, notices))
    // The next lock may find room.
    start.catch(() => (this.holder = undefined))
    return start
  }
  private descriptorOf(file: OpenedFile, holder: Holder): Promise<number> {
    const known = this.descriptors.get(file)
    if (known) return known
    const taken = holder.take(file.handle, file.flags)
    this.descriptors.set(file, taken)
    taken.then(
      (fd) => file.closeWith(() => holder.close(fd)),
      () => this.descriptors.delete(file),
    )
    return taken
  }
}
