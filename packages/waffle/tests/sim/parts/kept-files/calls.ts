/** The calls of a thread at a descriptor that another thread may change, whichever core the kernel has. */
import { Errno, F, type Kernel, NONE, WOULD_BLOCK } from "../../../kernel/core.ts"
import { LeftToTypeScript } from "../../rust/core.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { untilWoken } from "../tables.ts"
import { MOST_MOVES } from "./plan.ts"

/** The whole process ends, so this thread leaves in the middle of its call. */
export class ToldToLeave extends Error {}

/** Both answer how many bytes they have moved, or an errno below 0. */
export interface KeptCalls {
  read(fd: number, into: Uint8Array): number
  write(fd: number, bytes: Uint8Array): number
}

/** As `Calls.fileOf` and `letGo` do it: the thread keeps the open file from the first look to the end of the call. */
class InTypeScript implements KeptCalls {
  constructor(
    private readonly kernel: Kernel,
    private readonly slot: number,
    private readonly woken: () => void,
  ) {}
  read(fd: number, into: Uint8Array): number {
    const { kernel, slot } = this
    return this.keeping(fd, (pipe) =>
      this.untilAnswered(() => kernel.readPipe(slot, pipe, false, into)),
    )
  }
  write(fd: number, bytes: Uint8Array): number {
    return this.keeping(fd, (pipe) => writeAll(bytes, (left) => this.writeSome(pipe, left)))
  }
  private writeSome(pipe: number, left: Uint8Array): number {
    const { kernel, slot } = this
    return this.untilAnswered(() => kernel.writePipe(slot, pipe, false, left))
  }
  private keeping(fd: number, call: (pipe: number) => number): number {
    const { kernel, slot } = this
    const file = kernel.useFile(slot, fd)
    if (file === NONE) return -Errno.BADF
    const answer = call(kernel.fileWord(file, F.Target))
    kernel.releaseFiles(slot)
    return answer
  }
  private untilAnswered(call: () => number): number {
    for (;;) {
      const answer = call()
      if (answer !== WOULD_BLOCK) return answer
      untilWoken(this.kernel, this.slot)
      this.woken()
    }
  }
}
/** What went in before something was wrong counts. */
function writeAll(bytes: Uint8Array, write: (left: Uint8Array, sent: number) => number): number {
  let sent = 0
  while (sent < bytes.length) {
    const wrote = write(bytes.subarray(sent), sent)
    if (wrote <= 0) return sent > 0 ? sent : wrote
    sent += wrote
  }
  return sent
}

/** `slot` is the row of the thread, and not that of its process. */
export function keptCallsFor(kernel: Kernel, slot: number, isInRust: boolean): KeptCalls {
  const woken = (): void => {
    if (kernel.isEnding(slot)) throw new ToldToLeave()
  }
  if (!isInRust) return new InTypeScript(kernel, slot, woken)
  const program = new ProgramInRust(kernel, slot, woken)
  return {
    read: (fd, into) => unlessClosed(kernel, slot, fd, () => program.read(fd, into)),
    write(fd, bytes) {
      const write = (sent: number): number =>
        unlessClosed(kernel, slot, fd, () => program.write(fd, bytes, sent))
      const answer = writeAll(bytes, (_left, sent) => write(sent))
      program.endWrite()
      return answer
    },
  }
}
/**
 * The core in Rust leaves a call to TypeScript when the descriptor stands for nothing, and that one looks again. The other thread may
 * have put a file there meanwhile. TypeScript would then make the whole call, and here Rust gets it once more.
 */
function unlessClosed(kernel: Kernel, slot: number, fd: number, call: () => number): number {
  for (let left = MOST_MOVES; ; left--) {
    try {
      return call()
    } catch (error) {
      if (!(error instanceof LeftToTypeScript)) throw error
      if (kernel.useFile(slot, fd) === NONE) return -Errno.BADF
      kernel.releaseFiles(slot)
      if (left === 0) throw error
    }
  }
}
