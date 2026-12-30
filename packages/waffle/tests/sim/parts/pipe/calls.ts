/** What the programs at a pipe ask the kernel for, whichever core it has. */
import type { WorkerKernel } from "../../../../kernel/worker/task/binding.ts"
import { Kernel } from "../../../kernel/core.ts"
import { ProgramInRust } from "../../rust/program.ts"
import type { PageOwner } from "../../../../kernel/core/page-in-rust.ts"
import { untilAnswered } from "../tables.ts"

export const [READ_FD, WRITE_FD] = [0, 1] as const
/** The only one. */
export const PIPE = 0

/** Each sleeps while it has to wait, or answers `-Errno.AGAIN` at a pipe that nobody waits for. */
export interface PipeCalls {
  /** How many bytes came, and none at the end. */
  read(into: Uint8Array): number
  /** One step of a write that has put `sent` of its bytes in already, and how many went in. */
  write(bytes: Uint8Array, sent: number): number
  /** The last step of a write is over. */
  endWrite(): void
}
/** What came, or a number: 0 at the end, `WOULD_BLOCK`, or an errno below 0. */
type PageRead = (most: number) => Uint8Array | number
export function pageReadFor(kernel: PageOwner, slot: number): PageRead {
  if (!(kernel instanceof Kernel)) {
    const pipes = kernel.page.pipesOf(slot)
    return (most) => pipes.read(READ_FD, most)!
  }
  return (most) =>
    kernel.update(() => {
      const bytes = new Uint8Array(Math.min(most, kernel.held(PIPE)))
      const count = kernel.fromPipe(slot, PIPE, false, bytes)
      return count > 0 ? bytes : count
    })
}
/** `isTrying` when the end of the pipe is one that nobody waits for. The core in Rust finds that out by itself. */
export function pipeCallsFor(kernel: WorkerKernel, slot: number, isTrying: boolean): PipeCalls {
  if (!(kernel instanceof Kernel)) {
    const program = new ProgramInRust(kernel, slot)
    return {
      read: (into) => program.read(READ_FD, into),
      write: (bytes, sent) => program.write(WRITE_FD, bytes, sent),
      endWrite: () => program.endWrite(),
    }
  }
  return {
    read: (into) => untilAnswered(kernel, slot, () => kernel.readPipe(slot, PIPE, isTrying, into)),
    write: (bytes, sent) =>
      untilAnswered(kernel, slot, () =>
        kernel.writePipe(slot, PIPE, isTrying, bytes.subarray(sent)),
      ),
    endWrite() {},
  }
}
