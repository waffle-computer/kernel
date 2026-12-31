/** A process that makes a child, and somebody who sends it or its whole group a signal once meanwhile. Only for the core in Rust. */
import type { Checked } from "../../lock/changes.ts"
import { FIRST_OF_PART } from "../calls.ts"

export enum Treats {
  /** The signal ends whoever gets it. */
  ENDS = 0,
  HANDLES = 1,
  /** It waits, because the process holds it back. */
  HOLDS_BACK = 2,
  /** The signal is SIGSTOP. */
  STOPS = 3,
}
export interface ForkPlan extends Checked {
  readonly treats: Treats
  /** The signal is for the process alone, and not for its group. */
  readonly isAlone: boolean
  /** The child comes from `posix_spawn`, in a group of its own. No part comes before it that nothing cuts short. */
  readonly isApart: boolean
  /** After SIGSTOP comes SIGCONT, to the same ones. */
  readonly goesOn: boolean
  /** Steps before the process forks, and before the signal is sent. */
  readonly rests: number
  readonly after: number
}
export enum Role {
  FORKER = 0,
  SENDER = 1,
}
export const ACTORS = 2

export enum N {
  /** `fork` has answered `a`. */
  FORKED = 1,
  /** The process in row `a` runs its handler. */
  HANDLES = 2,
  /** `kill` has answered `a`. */
  SENT = 3,
}
/** What the simulator saw. */
export enum Saw {
  /** The process in row `a` is `b` deep in a part that no signal cuts short. */
  INSIDE = FIRST_OF_PART,
  /** The signal has done something to the process in row `a`, or waits for it. */
  COMES = FIRST_OF_PART + 1,
  /** The row `a` is in use from now on. */
  BORN = FIRST_OF_PART + 2,
}
