/** The process that has the page's files with locks. The kernel gives locks to descriptors and lets processes wait for them. */
import { type ErrnoCode, Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { Errno as KernelErrno, P, PROC_BASE, WOULD_BLOCK } from "../../../tables/layout.ts"
import type { PageOwner } from "../../../core/page-in-rust.ts"
import type { RangeRequest } from "../../../core.ts"
import { LockErrno } from "../../../tables/file-locks.ts"
import type { PageFiles } from "../../page-files.ts"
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
export const bad = (errno: ErrnoCode, why: string): VfsErrnoError => new VfsErrnoError(errno, why)
export function failure(errno: number): VfsErrnoError {
  const [code, why] = FAILURES.get(errno) ?? [Errno.EIO, `Unknown error ${errno} of the kernel`]
  return bad(code, why)
}
export const NO_PROCESS = "The system has no room for one more process"

export interface Wanted extends RangeRequest {
  readonly inode: number
  readonly mayWait: boolean
}
/** These throw when the caller should not do that any more. */
export interface May {
  readonly lock: () => void
  readonly wait: () => void
}
/** The part of `Notices` that this needs. */
export type Watching = Pick<Notices, "watch">
/** What the holder works on. */
export interface Tables<Owner extends PageOwner = PageOwner> {
  readonly kernel: Owner
  readonly files: PageFiles
}

export abstract class Holder<Owner extends PageOwner = PageOwner> {
  private waiting: (() => void)[] = []
  private readonly wakeAt: number
  private readonly leave: () => void

  protected constructor(
    protected readonly tables: Tables<Owner>,
    readonly slot: number,
    notices: Watching,
  ) {
    this.wakeAt = PROC_BASE + slot * P.WORDS + P.Wake
    this.leave = notices.watch(this.wakeAt, () => this.goOn())
  }
  async stop(): Promise<void> {
    this.leave()
    await this.end()
  }
  /** When somebody keeps the lock of the tables, the system ends without this too. */
  protected abstract end(): Promise<unknown>

  /** The descriptor that has this file. */
  abstract descriptorOf(file: OpenedFile): Promise<number>
  /** As when a process closes a descriptor of a file: that ends its locks on ranges of it. */
  abstract dropRanges(inode: number): Promise<void>
  /** The page is in nobody's way as one who waits. Those of its calls that still do say so again when they look the next time. */
  abstract giveUp(): Promise<void>
  /** `WOULD_BLOCK` when it has to wait. */
  protected abstract tryToChange(fd: number, wanted: Wanted, may: May): Promise<number>

  /** Takes, changes or drops a lock, once it no longer has to wait for that. `may` says whether to go on. */
  async change(fd: number, wanted: Wanted, may: May): Promise<number> {
    const { words } = this.tables.kernel
    const { wakeAt } = this
    for (;;) {
      const seen = Atomics.load(words, wakeAt)
      const result = await this.tryToChange(fd, wanted, may)
      if (result !== WOULD_BLOCK) return result
      may.wait()
      if (Atomics.load(words, wakeAt) === seen)
        await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
  }
  /** Everybody who waits looks again. */
  goOn(): void {
    for (const go of this.waiting.splice(0)) go()
  }
}
