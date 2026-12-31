/** The page's locks on files in Rust, for the process of the page that has these files open. */
import { BLOCK } from "../abi/calls.ts"
import { Whence } from "../abi/wire.ts"
import { LockKind, LockMode, NO_END } from "../tables/file-locks.ts"
import type { PageCore } from "./page.ts"

/** What `fd_flock` can ask for, as `LOCK_SH` and the others of the C library. */
const NO_WAIT = 4
const FLOCK: Readonly<Record<LockMode, number>> = {
  [LockMode.READ]: 1,
  [LockMode.WRITE]: 2,
  [LockMode.NONE]: 8,
}
/** What `fd_lock` can ask for: about the locks of a process, and `OF_FILE` later the same about those of an open file. */
const Command = { SET: 1, SET_WAIT: 2, OF_FILE: 3 } as const

/** On which file is what the descriptor says. */
export interface RangeRequest {
  readonly kind: LockKind
  readonly mode: LockMode
  readonly start: number
  readonly end: number
}

/** Each takes the lock of the tables by itself. It throws `LockTaken` when somebody else has that, and then nothing has happened. */
export class LocksInRust {
  constructor(private readonly core: PageCore) {}

  /** As `Locks.change`, for descriptor `fd` of process `slot`. */
  change(slot: number, fd: number, request: RangeRequest, mayWait: boolean): number {
    const errno =
      request.kind === LockKind.FLOCK
        ? this.whole(slot, fd, request.mode, mayWait)
        : this.range(slot, fd, request, mayWait)
    if (errno === undefined) return this.core.sure(errno)
    return errno === BLOCK ? BLOCK : -errno
  }
  private whole(slot: number, fd: number, mode: LockMode, mayWait: boolean): number | undefined {
    const operation = FLOCK[mode] | (mayWait ? 0 : NO_WAIT)
    return this.core.make(slot, ({ runtime_fs }) => runtime_fs.fd_flock(fd, operation))
  }
  private range(
    slot: number,
    fd: number,
    { kind, mode, start, end }: RangeRequest,
    mayWait: boolean,
  ): number | undefined {
    const { core } = this
    const set = mayWait ? Command.SET_WAIT : Command.SET
    const command = kind === LockKind.FILE ? Command.OF_FILE + set : set
    const length = end === NO_END ? 0 : end - start + 1
    return core.make(slot, ({ runtime_fs }) =>
      runtime_fs.fd_lock(fd, command, mode, Whence.SET, BigInt(start), BigInt(length), core.answer),
    )
  }
  /** Nobody makes the call again that waits for a lock. */
  giveUp(slot: number): void {
    this.core.needed.releaseFiles(slot)
  }
  /** One of those who share an open file closes it. The process loses its ranges there, as with a descriptor of its own. */
  unlockRanges(slot: number, inode: number): void {
    this.core.needed.unlockRanges(slot, inode)
  }
}
