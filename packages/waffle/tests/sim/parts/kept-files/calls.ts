/** The calls of a thread at a descriptor that another thread may change, whichever core the kernel has. */
import type { WorkerKernel } from "../../../../kernel/worker/task/binding.ts"
import { Kernel } from "../../../kernel/core.ts"
import { Errno, F, NONE, WOULD_BLOCK } from "../../../../kernel/tables/layout.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { isEnding, untilWoken } from "../tables.ts"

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
export function keptCallsFor(kernel: WorkerKernel, slot: number): KeptCalls {
  const woken = (): void => {
    if (isEnding(kernel, slot)) throw new ToldToLeave()
  }
  if (kernel instanceof Kernel) return new InTypeScript(kernel, slot, woken)
  const program = new ProgramInRust(kernel, slot, woken)
  return {
    read: (fd, into) => program.read(fd, into),
    write(fd, bytes) {
      const answer = writeAll(bytes, (_left, sent) => program.write(fd, bytes, sent))
      program.endWrite()
      return answer
    },
  }
}
