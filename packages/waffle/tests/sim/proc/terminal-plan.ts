/** What happens at one pseudo-terminal, and what its processes hear of it. */

/** The processes that hold the master, and those that hold the slave. */
export const MASTERS = 2
export const SLAVES = 3

export function isMaster(who: number): boolean {
  return who < MASTERS
}

/** How a raw terminal lets a read of the slave wait. */
export interface Mode {
  /** A read waits for so many bytes, */
  readonly vmin: number
  /** but no longer than so many tenths of a second. */
  readonly vtime: number
}

export const VTIME_MS = 100

export const StepKind = {
  READ: "read",
  WRITE: "write",
  /** A signal ends the call of a process, which takes it back. */
  WITHDRAW: "withdraw",
  STOP: "stop",
  CONTINUE: "continue",
  /** The process ends. */
  LEAVE: "leave",
  PAUSE: "pause",
} as const

/** When a process takes its call back. */
export const Withdrawal = {
  /** The terminal's owner hears of it at once. */
  TOLD: "told",
  /** The owner finds out when it next looks at the call. */
  UNTOLD: "untold",
  /** Right before the owner claims the call to answer it. */
  AT_CLAIM: "at-claim",
} as const
export type Withdrawal = (typeof Withdrawal)[keyof typeof Withdrawal]

interface ProcessStep {
  readonly who: number
}

export type Step =
  | (ProcessStep & {
      readonly kind: typeof StepKind.READ | typeof StepKind.WRITE
      readonly size: number
    })
  | (ProcessStep & { readonly kind: typeof StepKind.WITHDRAW; readonly how: Withdrawal })
  | (ProcessStep & { readonly kind: typeof StepKind.STOP | typeof StepKind.LEAVE })
  | (ProcessStep & {
      readonly kind: typeof StepKind.CONTINUE
      /** The process handles the signal, which ends its call. */
      readonly handled: boolean
    })
  | { readonly kind: typeof StepKind.PAUSE; readonly ms: number }

export const NewsKind = { ANSWER: "answer", WITHDRAWN: "withdrawn" } as const

/** What became of a call. */
export type News = {
  readonly who: number
  readonly call: number
  /** The time on the owner's clock. */
  readonly at: number
} & (
  | {
      readonly kind: typeof NewsKind.ANSWER
      /** The owner had claimed the call, and had not answered it before. */
      readonly isDue: boolean
      readonly result: number
      readonly bytes: Uint8Array
    }
  | { readonly kind: typeof NewsKind.WITHDRAWN }
)

/** How many bytes the terminal says are there to read. */
export interface Unread {
  /** For the slaves. */
  readonly input: number
  /** For the masters. */
  readonly output: number
}

/** One turn of the terminal's owner. */
export interface Turn {
  /** As a poll sees it after the turn, while there is a terminal. */
  readonly unread: Unread | undefined
  /** What happened since the last turn. */
  readonly before: readonly News[]
  /** What the turn brought about, in this order. */
  readonly after: readonly News[]
  readonly now: number
}

const PERIOD = 31
const WRITER_SHIFT = 5

/** The `offset`th byte that a process writes. A lost or repeated part of a stream shows. */
export function byteOf(who: number, offset: number): number {
  return (who << WRITER_SHIFT) | (offset % PERIOD)
}
