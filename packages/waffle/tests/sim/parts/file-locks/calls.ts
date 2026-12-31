/** How the programs ask for locks. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { F } from "../../../../kernel/tables/layout.ts"
import { HandleField } from "../../../kernel/core.ts"
import { LockKind } from "../../../../kernel/tables/file-locks.ts"
import { Ask, ProgramInRust } from "../../rust/program.ts"
import { AT, fileWord, type HasWords } from "../tables.ts"
import { LAST_BYTE, type Request } from "./plan.ts"

export interface LockCalls {
  /** Takes, changes or drops a lock. 0, or an errno below 0. It sleeps while it has to wait. */
  change(request: Request, mayWait: boolean): number
}
/** The number of the file in the store. A handle that is open says it. */
export function inodeBehind(kernel: HasWords, file: number): number {
  const handle = fileWord(kernel, file, F.Target)
  return kernel.words[AT.base + AT.handle + handle * HandleField.WORDS + HandleField.INODE]!
}

class InRust implements LockCalls {
  private readonly program: ProgramInRust
  constructor(
    kernel: WorkerInRust,
    slot: number,
    private readonly kind: LockKind,
  ) {
    this.program = new ProgramInRust(kernel, slot)
  }
  change({ file, mode, from, to }: Request, mayWait: boolean): number {
    const { program, kind } = this
    const ask = mayWait ? Ask.SET_WAIT : Ask.SET
    if (kind === LockKind.FLOCK) return program.lock(file, kind, ask, mode, 0, 0)
    return program.lock(file, kind, ask, mode, from, to === LAST_BYTE ? 0 : to - from + 1)
  }
}
export const lockCallsFor = (kernel: WorkerInRust, slot: number, kind: LockKind): LockCalls =>
  new InRust(kernel, slot, kind)
