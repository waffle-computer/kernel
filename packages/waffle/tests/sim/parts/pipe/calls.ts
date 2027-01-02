/** What the programs at a pipe ask the kernel for. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { ProgramInRust } from "../../rust/program.ts"
import type { PageOwner } from "../../../../kernel/core/page-in-rust.ts"

export const [READ_FD, WRITE_FD] = [0, 1] as const
/** The only one. */
export const PIPE = 0

/** Each sleeps while it has to wait, or answers `-Errno.AGAIN` at a pipe that nobody waits for. */
export interface PipeCalls {
  /** How many bytes came, and none at the end. */
  read(into: Uint8Array): number
  /**
   * One step of a write that has put `sent` of its bytes in already, and how many went in. `returned` hears when it has given a
   * block back that it had on loan in vain. It tries once more after that.
   */
  write(bytes: Uint8Array, sent: number, returned: () => void): number
  /** The last step of a write is over. */
  endWrite(): void
}
/** What came, or a number: 0 at the end, `WOULD_BLOCK`, or an errno below 0. */
type PageRead = (most: number) => Uint8Array | number
export function pageReadFor(kernel: PageOwner, slot: number): PageRead {
  const pipes = kernel.page.pipesOf(slot)
  return (most) => pipes.read(READ_FD, most)!
}
export function pipeCallsFor(kernel: WorkerInRust, slot: number): PipeCalls {
  const program = new ProgramInRust(kernel, slot)
  return {
    read: (into) => program.read(READ_FD, into),
    write: (bytes, sent, returned) => program.write(WRITE_FD, bytes, sent, returned),
    endWrite: () => program.endWrite(),
  }
}
