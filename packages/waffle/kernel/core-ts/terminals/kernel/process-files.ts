/** `pidfd_open`: a descriptor that stands for a process, whatever becomes of its number, and is ready once the process has ended. */
import type { FileType, Kernel } from "../../combined/kernel/kernel.ts"
import { Ready } from "../../../tables/process.ts"
import { Access, Errno, F, FD_CLOEXEC, NONE, P, ProcState } from "../../../tables/layout.ts"
import { newFileFor } from "./epoll.ts"
import { claim, flagsOf } from "./events.ts"
import { Kind } from "../../../tables/kinds.ts"
import { Life, MAX_PROCESS_FILES, PROCESS_FILE_BASE, PROCESS_FILES_OPEN, ProcessFile as R } from "../../../tables/rows.ts"

export class ProcessFiles implements FileType {
  constructor(readonly kernel: Kernel) {
    kernel.types[Kind.PROCESS] = this
  }
  private row(file: number): number {
    return PROCESS_FILE_BASE + this.kernel.fileWord(file, F.Target) * R.WORDS
  }
  /** As on Linux, the program that an `exec` starts does not get it, whether anybody has asked for that or not. */
  create(slot: number, pid: number, nonblock: boolean): number {
    if (pid <= 0) return -Errno.INVAL
    const { kernel } = this
    return kernel.update(() => {
      const process = kernel.find(pid)
      if (process === NONE) return -Errno.SRCH
      const object = claim(kernel, PROCESS_FILE_BASE, R.WORDS, MAX_PROCESS_FILES)
      if (object < 0) return -Errno.NFILE
      const row = PROCESS_FILE_BASE + object * R.WORDS
      const hasEnded = kernel.proc(process, P.State) === (ProcState.Zombie as number)
      kernel.set(row + R.Life, hasEnded ? Life.Ended : Life.Runs)
      kernel.set(row + R.Pid, pid)
      kernel.set(PROCESS_FILES_OPEN, kernel.words[PROCESS_FILES_OPEN]! + 1)
      return newFileFor(kernel, slot, Kind.PROCESS, object, flagsOf(nonblock), FD_CLOEXEC)
    })
  }
  closed(file: number): void {
    this.kernel.set(this.row(file) + R.Life, Life.None)
    this.kernel.set(PROCESS_FILES_OPEN, this.kernel.words[PROCESS_FILES_OPEN]! - 1)
  }
  readiness(file: number, want: number): number {
    const life = this.kernel.words[this.row(file) + R.Life]!
    const isGone = life === (Life.Gone as number)
    return (want & Access.Read && life !== (Life.Runs as number) ? Ready.In : 0) | (isGone ? Ready.Hup : 0)
  }
  watch(file: number, _want: number, on: (list: number) => void): void {
    on(this.row(file) + R.Wait)
  }
}
