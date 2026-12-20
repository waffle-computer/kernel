import { RIGHT_FD_WRITE } from "../../core/rights.js"
import type { FsContext } from "../kernel/process-table.js"
import type { RequestSnapshot } from "./dispatcher-state.js"
import { ROOT_GRANT_AUTHORITY_FD } from "./slot-description.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { DescriptorBorrow, ProcessFdEntry, ProcessFdTable } from "../kernel/ofd.js"
import type { GrantRequirement } from "./grant-requirements.js"
import { CallHold, WORD_CALL_HOLD } from "./lane-layout.js"

/**
 * The kernel resolves a call's operands once, before any handler can await. As long as
 * the slots stay put, their references suffice. Only a close or replacement needs to
 * turn the borrow into retained OFDs. Each attachment owns at most one such borrow.
 */
export class LaneDescriptors implements DescriptorBorrow {
  readonly entries: ProcessFdEntry[] = []
  retained = false
  private table: ProcessFdTable | undefined
  private resultFd: number | undefined

  constructor(private readonly ctrl: Int32Array) {}

  /** A call can open a new file at its own directory's number after a sibling closed
   * the directory. Follow-up I/O names the new file. Its grant still comes from the directory. */
  opened(fd: number): void {
    if (this.retained && this.lookup(fd)) this.resultFd = fd
  }

  lookup(fd: number): ProcessFdEntry | undefined {
    if (this.resultFd === fd) return undefined
    for (const entry of this.entries) if (entry.fd === fd) return entry
    return undefined
  }

  authorize(
    proc: Pick<FsContext, "fds" | "rootGrant">,
    requirements: readonly GrantRequirement[],
  ): void {
    const { fds } = proc
    if (!this.table) this.borrowOperands(fds, requirements)
    for (const { fd, right, anyOf, inheriting } of requirements) {
      const entry = fd === ROOT_GRANT_AUTHORITY_FD ? undefined : this.operand(fds, fd)
      if (entry && !inheriting) {
        fds.requireWasiRight(entry, right, anyOf)
        continue
      }
      const grant = entry?.grant ?? proc.rootGrant
      if (!grant) throw new VfsErrnoError(Errno.ENOTCAPABLE, "Missing root grant")
      const held = (inheriting ? grant.inheriting : grant.base) & right
      if (anyOf ? held === 0n : held !== right)
        throw new VfsErrnoError(Errno.ENOTCAPABLE, "Grant lacks the right")
    }
  }

  private borrowOperands(fds: ProcessFdTable, requirements: readonly GrantRequirement[]): void {
    // Resolve every real operand before publishing the borrow. A root-only call
    // never acquires a slot or changes the lane's hold word.
    try {
      for (const { fd } of requirements) {
        if (fd !== ROOT_GRANT_AUTHORITY_FD && !this.lookup(fd)) this.entries.push(fds.require(fd))
      }
    } catch (error) {
      this.entries.length = 0
      throw error
    }
    if (!this.entries.length) return
    this.table = fds
    fds.borrow(this)
    Atomics.store(this.ctrl, WORD_CALL_HOLD, CallHold.BORROWED)
  }

  private operand(fds: ProcessFdTable, fd: number): ProcessFdEntry {
    const entry = this.entries.find((held) => held.fd === fd)
    if (fds !== this.table || !entry) throw new VfsErrnoError(Errno.EBADF, "Invalid call operand")
    return entry
  }

  /** Race the guest's release. If it already returned, no reference is needed. Otherwise
   * the guest sees RETAINED and wakes the kernel even if it makes no further requests. */
  promote(): void {
    const previous = Atomics.compareExchange(
      this.ctrl,
      WORD_CALL_HOLD,
      CallHold.BORROWED,
      CallHold.RETAINED,
    )
    if (previous === CallHold.NONE) return this.release()
    if (previous === CallHold.RETAINED) return
    for (const entry of this.entries) entry.ofd.retain()
    this.retained = true
  }

  collect(): void {
    if (this.table && Atomics.load(this.ctrl, WORD_CALL_HOLD) === CallHold.NONE) this.release()
  }

  release(): void {
    this.table?.releaseBorrow(this)
    this.table = undefined
    this.resultFd = undefined
    this.entries.length = 0
    this.retained = false
  }
}

/** The private mode is only for a checked, unpositioned stderr transfer. */
export function requireDiagnosticWrite(req: RequestSnapshot, file: boolean): void {
  const right = req.grantRequirements[0]
  if (
    !file ||
    req.arg0 !== 2n ||
    req.arg1 !== 0n ||
    req.arg2 <= 0n ||
    req.grantRequirements.length !== 1 ||
    right?.fd !== 2 ||
    right.right !== RIGHT_FD_WRITE ||
    right.inheriting ||
    right.anyOf
  )
    throw new VfsErrnoError(Errno.EINVAL, "invalid diagnostic write")
}
