/** What the programs at a pipe ask the kernel for, whichever core it has. */
import type { Kernel } from "../../../kernel/core.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { untilAnswered } from "../tables.ts"

export const [READ_FD, WRITE_FD] = [0, 1] as const
/** The only one. */
export const PIPE = 0

/** Each sleeps while it has to wait. */
export interface PipeCalls {
  /** How many bytes came, and none at the end. */
  read(into: Uint8Array): number
  /** One step of a write that has put `sent` of its bytes in already, and how many went in. */
  write(bytes: Uint8Array, sent: number): number
  /** The last step of a write is over. */
  endWrite(): void
}
export function pipeCallsFor(kernel: Kernel, slot: number, isInRust: boolean): PipeCalls {
  if (isInRust) {
    const program = new ProgramInRust(kernel, slot)
    return {
      read: (into) => program.read(READ_FD, into),
      write: (bytes, sent) => program.write(WRITE_FD, bytes, sent),
      endWrite: () => program.endWrite(),
    }
  }
  return {
    read: (into) => untilAnswered(kernel, slot, () => kernel.readPipe(slot, PIPE, false, into)),
    write: (bytes, sent) =>
      untilAnswered(kernel, slot, () => kernel.writePipe(slot, PIPE, false, bytes.subarray(sent))),
    endWrite() {},
  }
}
