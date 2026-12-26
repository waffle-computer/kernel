/** A thread that holds a signal back for a while, again and again, and somebody who sends it once. */
import type { Checked } from "../../lock/changes.ts"
import { FIRST_OF_PART } from "../calls.ts"

export interface MaskPlan extends Checked {
  /** How often the thread holds the signal back and lets it in again, and how often it looks for one meanwhile. */
  readonly rounds: number
  readonly looks: number
  /** Steps before each time that it holds the signal back. It doesn't look for one then. */
  readonly rests: number
  /** Another thread is the first one of the process. It holds everything back and does nothing. */
  readonly isSecond: boolean
  /** The signal has a handler. Otherwise it ends the process. */
  readonly isCaught: boolean
  /** Steps before it is sent. */
  readonly after: number
}
export enum Role {
  HOLDER = 0,
  SENDER = 1,
}
export const ACTORS = 2

export enum N {
  /** The call that holds the signal back has returned, in round `a`. */
  HOLDS = 1,
  /** The thread is about to let it in again. */
  LETS_IN = 2,
  /** It runs the handler of signal `a`. */
  HANDLES = 3,
  /** `kill` has answered `a`. */
  SENT = 4,
  /** The thread is about to make the call that holds the signal back, in round `a`. */
  BLOCKS = 5,
}
/** What the simulator saw. */
export enum Saw {
  /** Signal `b` is to end the thread or process in row `a`. */
  ENDS = FIRST_OF_PART,
  /** Signals `b` wait for the one in row `a`, in its field `d`. */
  WAITS = FIRST_OF_PART + 1,
  /** The one in row `a` holds the signals `b` back from now on. */
  MASKS = FIRST_OF_PART + 2,
}
