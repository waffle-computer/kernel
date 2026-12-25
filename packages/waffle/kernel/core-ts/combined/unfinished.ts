/** What a call that a Worker makes for a process knows from one try to the next. The thread `waiter` waits in between. */
export class Unfinished {
  /** How often it has asked the disk for something. */
  asked = 0
  /** For what it waits, as `ask_disk` has told it. */
  what: bigint | undefined
  /** Whether the descriptor closes with `exec` that it gets when somebody opens the other end of its FIFO. */
  half: number | undefined
  constructor(readonly waiter: number) {}
}
