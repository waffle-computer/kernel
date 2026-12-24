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
  type Files,
  type Kernel,
  LockErrno,
  LockKind,
  LockMode,
  NO_END,
  NONE,
  OpenFlag,
  P,
  PROC_BASE,
  WOULD_BLOCK,
} from "../../../core.ts"
import { addedTo } from "../../../core-install.ts"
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

/** Whoever has the kernel's own lock for longer never gives it back. */
const LOCK_LIMIT_MS = 1_000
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

/** The process that has the files. */
class Holder {
  private waiting: (() => void)[] = []
  private readonly wakeAt: number
  private readonly leave: () => void

  private constructor(
    private readonly kernel: Kernel,
    private readonly slot: number,
    notices: Watching,
  ) {
    this.wakeAt = PROC_BASE + slot * P.WORDS + P.Wake
    this.leave = notices.watch(this.wakeAt, () => this.goOn())
  }
  static async start(kernel: Kernel, notices: Watching): Promise<Holder> {
    const slot = await kernel.whenTaken(() => kernel.createHost(kernel.worker))
    if (slot < 0) throw bad(Errno.ENOLCK, "The system has no room for one more process")
    return new Holder(kernel, slot, notices)
  }
  async stop(): Promise<void> {
    this.leave()
    // When somebody keeps the lock, the system ends without this too.
    await this.kernel.whenTaken(() => this.kernel.end(this.slot, 0), LOCK_LIMIT_MS)
  }

  /** The descriptor that has this handle of the store from now on. */
  take(handle: number, flags: number): Promise<number> {
    const { kernel, slot } = this
    const reads = flags & OpenFlag.READ ? Access.Read : 0
    const writes = flags & OpenFlag.WRITE ? Access.Write : 0
    return kernel.whenTaken(() => {
      // What kind of file it is matters only to programs, and none has it.
      const file = kernel.newFile(FileKind.Regular, handle, (reads | writes) << FILE_ACCESS, slot)
      const fd = file === NONE ? -KernelErrno.NFILE : kernel.bind(slot, 0, file, 0)
      // After an error, nothing of this has happened.
      if (fd < 0) throw failure(-fd)
      return fd
    })
  }
  async close(fd: number): Promise<void> {
    await this.kernel.whenTaken(() => this.kernel.close(this.slot, fd))
  }
  /** As when a process closes a descriptor of a file: that ends its locks on ranges of it. */
  async dropRanges(inode: number): Promise<void> {
    const { kernel, slot } = this
    const { locks } = addedTo(kernel)
    await kernel.whenTaken(() => kernel.update(() => locks.descriptorClosed(slot, NONE, inode)))
  }

  /** What `work` answers once it no longer has to wait. `mayWait` throws when it should not. */
  async until(fd: number, work: HolderWork, mayWait: () => void): Promise<number> {
    const { kernel, slot, wakeAt } = this
    for (;;) {
      const seen = Atomics.load(kernel.words, wakeAt)
      const result = await kernel.whenTaken(() => work(slot, kernel.file(slot, fd)))
      if (result !== WOULD_BLOCK) return result
      mayWait()
      if (Atomics.load(kernel.words, wakeAt) === seen)
        await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
  }
  /** Everybody who waits looks again. */
  goOn(): void {
    for (const go of this.waiting.splice(0)) go()
  }
  /** The page is in nobody's way as one who waits. Those of its calls that still do say so again when they look the next time. */
  async giveUp(): Promise<void> {
    const { locks } = addedTo(this.kernel)
    await this.kernel.whenTaken(() => locks.giveUp(this.slot))
  }
}
type HolderWork = (slot: number, file: number) => number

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
    private readonly files: Files,
    private readonly notices: Watching,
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
    const { locks } = addedTo(this.kernel)
    if (kind === LockKind.PROCESS) this.hasRanges = true
    const mustBeWanted = (): void => {
      if (closed.aborted) throw bad(Errno.EBADF, "The file is closed")
      if (signal?.aborted) throw bad(Errno.EINTR, "Nobody wants the lock any more")
    }
    const mustGoOn = (): void => {
      mustBeWanted()
      if (this.isOver) throw bad(Errno.EINTR, "The runtime ends")
    }
    const fd = await this.descriptorOf(file, holder)
    const change: HolderWork = (slot, row) => {
      mustBeWanted()
      const [start, end] =
        kind === LockKind.FLOCK ? EVERYTHING : rangeOf(files.seekBase(handle, whence), order)
      const request = { kind, inode: files.inoOf(handle), mode, start, end }
      return locks.change(slot, row, request, mayWait)
    }
    try {
      const errno = await holder.until(fd, change, mustGoOn)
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
    const start = (this.holder ??= Holder.start(this.kernel, this.notices))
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
