/** The page's locks on files in Rust, for the process that has the page's files with locks. */
import { BLOCK } from "../abi/calls.ts"
import { Whence } from "../abi/wire.ts"
import { LockKind, LockMode, type LockRequest, NO_END } from "../core-ts/terminals/kernel/locks.ts"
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
export type RangeRequest = Omit<LockRequest, "inode">

/** Each answers `undefined` when TypeScript has to make the change. Nothing has happened then. */
export class LocksInRust {
  constructor(private readonly core: PageCore) {}

  /** As `Locks.change`, for descriptor `fd` of process `slot`. */
  change(slot: number, fd: number, request: RangeRequest, mayWait: boolean): number | undefined {
    const errno =
      request.kind === LockKind.FLOCK
        ? this.whole(slot, fd, request.mode, mayWait)
        : this.range(slot, fd, request, mayWait)
    return errno === undefined || errno === BLOCK ? errno : -errno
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
  giveUp(slot: number): true | undefined {
    return this.core.ask((core) => core.releaseFiles(slot))
  }
  /** The page closes a file that the process need not have. It loses its ranges there, as with a descriptor of its own. */
  unlockRanges(slot: number, inode: number): true | undefined {
    return this.core.ask((core) => core.unlockRanges(slot, inode))
  }
  /** 0 or an errno. */
  close(slot: number, fd: number): number | undefined {
    return this.core.make(slot, ({ wasi_snapshot_preview1: wasi }) => wasi.fd_close(fd))
  }
}
