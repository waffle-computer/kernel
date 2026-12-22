export const TerminalCheck = {
  /** Each side reads all that the other side was told it wrote, once and in order. */
  DATA: "terminals.deliver-every-byte-once",
  /** A call gets one answer, and none once its process took it back or ended. */
  ANSWERS: "terminals.answer-a-call-once",
  /** No call waits for what is already there, or for what cannot come any more. */
  WAITS: "terminals.let-nobody-wait-for-nothing",
  /** A read gives up exactly when its terminal's mode says so. */
  TIME: "terminals.keep-to-the-time-of-a-read",
  /** A call fails only when a signal ended it, or when the other side is gone. */
  ERRORS: "terminals.fail-only-for-a-reason",
  /** No waiter, terminal, transfer or timer outlives the processes. */
  CLEAN: "terminals.leave-nothing-behind",
} as const
export type TerminalCheck = (typeof TerminalCheck)[keyof typeof TerminalCheck]

export const TerminalWitness = {
  /** A process took its call back right before the owner could claim it. */
  LOST_CLAIM: "terminals.lost-the-claim-of-a-call",
  INTERRUPTED: "terminals.interrupted-a-call",
  /** A write had to wait for room. */
  FULL: "terminals.made-a-writer-wait",
  /** A read ended with nothing, because its time was over. */
  TIMED_OUT: "terminals.ended-a-read-with-nothing",
  /** A read ended with less than it waited for, because nothing more came in time. */
  SHORT: "terminals.ended-a-read-early",
  /** The last master left while a slave waited. */
  HUNG_UP: "terminals.hung-up-on-a-reader",
  /** The last slave left while a master waited. */
  DESERTED: "terminals.left-a-master-alone",
} as const
export type TerminalWitness = (typeof TerminalWitness)[keyof typeof TerminalWitness]
