/** In the place of a program of the system image: whoever fills the file has its contents. */
export const NO_PROGRAM = 0
/** Contents on their way into a file whose own ones are elsewhere, see `fills.rs` of the core. */
export interface Filling {
  /** The row of the file, and its number, because another one may have that row by now. */
  readonly row: number
  readonly file: number
  /** The program of the system image that has them, counted from 1, or `NO_PROGRAM`. */
  readonly program: number
  /** The page where the next step begins. */
  first: number
}
/** In the place of a thread: the Worker works for itself. Nobody wakes it, so it looks now and then. */
export const NO_THREAD = -1
/** What a call that a Worker makes for a process knows from one try to the next. The thread `waiter` waits in between. */
export class Unfinished {
  /** How often it has asked the disk for something. */
  asked = 0
  /** For what it waits, as `ask_disk` has told it. */
  what: bigint | undefined
  /** Whether the disk has brought something for the waiting thread, which stays in memory until the call is over. */
  hasAskedDisk = false
  /** Whether the descriptor closes with `exec` that it gets when somebody opens the other end of its FIFO. */
  half: number | undefined
  /** What has to be in a file before the call can be made. */
  filling: Filling | undefined
  /** Whether it has asked the page for something. */
  hasAskedPage = false
  constructor(readonly waiter: number) {}
}
