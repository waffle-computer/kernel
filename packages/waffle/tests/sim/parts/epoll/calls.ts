/** What a program asks an epoll for. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import type { Ctl } from "../../../../kernel/tables/events.ts"
import { ProgramInRust } from "../../rust/program.ts"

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
export const epollCallsFor = (kernel: WorkerInRust, slot: number): EpollCalls =>
  new ProgramInRust(kernel, slot)
