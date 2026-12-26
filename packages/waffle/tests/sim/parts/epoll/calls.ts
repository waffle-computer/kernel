/** What a program asks an epoll for, whichever core the kernel has. */
import { type Ctl, Epolls, F, type Kernel } from "../../../kernel/core.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { untilAnswered } from "../tables.ts"

/** Hears that the watch with this number has these events. `upper` is the other half of the number. */
type Tell = (number: number, upper: number, events: number) => void
export interface EpollCalls {
  /** Begins, changes or ends a watch of `fd`. */
  control(
    epoll: number,
    how: Ctl,
    fd: number,
    events: number,
    number: number,
    upper: number,
  ): number
  /** Sleeps until there is news, and answers how many watches have some. */
  wait(epoll: number, most: number, tell: Tell): number
  /** What is there, or an errno. The pipe is one that nobody waits for. */
  read(fd: number, into: Uint8Array): number
}
export const pipeBehind = (kernel: Kernel, slot: number, fd: number): number =>
  kernel.fileWord(kernel.file(slot, fd), F.Target)

export function epollCallsFor(kernel: Kernel, slot: number, isInRust: boolean): EpollCalls {
  // Also with the other core, because changes in TypeScript call the watches through it.
  const epolls = new Epolls(kernel)
  if (isInRust) return new ProgramInRust(kernel, slot)
  return {
    control: (epoll, how, fd, events, number, upper) =>
      epolls.control(slot, epoll, how, fd, events, number, upper),
    wait: (epoll, most, tell) =>
      untilAnswered(kernel, slot, () =>
        epolls.wait(slot, epoll, most, false, (_index, events, number, upper) =>
          tell(number, upper, events),
        ),
      ),
    read: (fd, into) => kernel.readPipe(slot, pipeBehind(kernel, slot, fd), true, into),
  }
}
