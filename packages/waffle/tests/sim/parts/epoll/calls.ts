/** What a program asks an epoll for, whichever core the kernel has. */
import type { WorkerKernel } from "../../../../kernel/worker/task/binding.ts"
import type { Ctl } from "../../../../kernel/tables/events.ts"
import { Epolls, Kernel } from "../../../kernel/core.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { targetOf, untilAnswered } from "../tables.ts"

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
export function epollCallsFor(kernel: WorkerKernel, slot: number): EpollCalls {
  if (!(kernel instanceof Kernel)) return new ProgramInRust(kernel, slot)
  const epolls = new Epolls(kernel)
  return {
    control: (epoll, how, fd, events, number, upper) =>
      epolls.control(slot, epoll, how, fd, events, number, upper),
    wait: (epoll, most, tell) =>
      untilAnswered(kernel, slot, () =>
        epolls.wait(slot, epoll, most, false, (_index, events, number, upper) =>
          tell(number, upper, events),
        ),
      ),
    read: (fd, into) => kernel.readPipe(slot, targetOf(kernel, slot, fd), true, into),
  }
}
