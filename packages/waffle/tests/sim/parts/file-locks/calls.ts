/** How the programs ask for locks, whichever core the kernel has. */
import { F, LockKind, type LockRequest, Locks, NO_END } from "../../../kernel/core.ts"
import { Ask, ProgramInRust } from "../../rust/program.ts"
import { type Tables, untilAnswered } from "../tables.ts"
import { LAST_BYTE, type Request } from "./plan.ts"

export interface LockCalls {
  /** Takes, changes or drops a lock. 0, or an errno below 0. It sleeps while it has to wait. */
  change(request: Request, mayWait: boolean): number
}
export const inodeBehind = ({ kernel, files }: Tables, file: number): number =>
  files.inoOf(kernel.fileWord(file, F.Target))

class InTypeScript implements LockCalls {
  private readonly locks: Locks
  constructor(
    private readonly tables: Tables,
    private readonly slot: number,
    private readonly kind: LockKind,
  ) {
    this.locks = new Locks(tables.kernel)
  }
  private wanted(file: number, { mode, from, to }: Request): LockRequest {
    const { kind } = this
    const inode = inodeBehind(this.tables, file)
    if (kind === LockKind.FLOCK) return { kind, inode, mode, start: 0, end: NO_END }
    return { kind, inode, mode, start: from, end: to === LAST_BYTE ? NO_END : to }
  }
  change(request: Request, mayWait: boolean): number {
    const { slot, locks } = this
    const { kernel } = this.tables
    const file = kernel.file(slot, request.file)
    const wanted = this.wanted(file, request)
    return untilAnswered(kernel, slot, () => locks.change(slot, file, wanted, mayWait))
  }
}
class InRust implements LockCalls {
  private readonly program: ProgramInRust
  constructor(
    { kernel }: Tables,
    slot: number,
    private readonly kind: LockKind,
  ) {
    this.program = new ProgramInRust(kernel, slot)
    // For whatever the core in Rust leaves to the other one.
    new Locks(kernel)
  }
  change({ file, mode, from, to }: Request, mayWait: boolean): number {
    const { program, kind } = this
    const ask = mayWait ? Ask.SET_WAIT : Ask.SET
    if (kind === LockKind.FLOCK) return program.lock(file, kind, ask, mode, 0, 0)
    return program.lock(file, kind, ask, mode, from, to === LAST_BYTE ? 0 : to - from + 1)
  }
}
export const lockCallsFor = (
  tables: Tables,
  slot: number,
  kind: LockKind,
  isInRust: boolean,
): LockCalls => new (isInRust ? InRust : InTypeScript)(tables, slot, kind)
