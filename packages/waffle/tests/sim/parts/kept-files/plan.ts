/**
 * A process with two threads. One of them reads from a descriptor or writes to it, and the other one closes that descriptor meanwhile,
 * or puts another file there. A call goes on with the open file that it began with. Another process has the far ends.
 */
import type { Checked } from "../../lock/changes.ts"
import { FIRST_OF_PART } from "../calls.ts"

/** What the descriptor stands for: one of two pipes, or nothing. */
export enum Place {
  FIRST = 0,
  SECOND = 1,
  NOWHERE = 2,
}
export const PIPES = 2

/** So often does the second thread change the descriptor in one run. */
export const MOST_MOVES = 2
export interface Move {
  readonly to: Place.SECOND | Place.NOWHERE
  /** The second thread rests so long before it. */
  readonly afterMs: number
}
export interface KeptPlan extends Checked {
  /** The first thread reads. Otherwise it writes. */
  readonly reads: boolean
  /** How many bytes each of its calls asks for. */
  readonly calls: readonly number[]
  readonly moves: readonly Move[]
  /** Whether each thread ends the whole process when it is through, and not only itself. */
  readonly exits: readonly boolean[]
  /** What the other process writes to each of the pipes. When it reads, it goes to the end of the first pipe and then of the second. */
  readonly far: readonly [first: number, second: number]
  /** The other process rests so long before it begins. */
  readonly farAfterMs: number
}

/** Who takes part. The first two are threads of one process. */
export const [CALLER, HELPER, PARTNER] = [0, 1, 2] as const
export const ACTORS = 3

export enum N {
  /** The first thread begins a call for `a` bytes, and it is over with the answer `b`. */
  CALLS = 1,
  ANSWERED = 2,
  /** Letters that count on, from writer `a`, beginning with the letter `b`, and `d` of them. */
  RUN = 3,
  /** The descriptor is about to stand for `a`, and does so now. */
  MOVES = 4,
  MOVED = 5,
  /** The other process is about to let go of its end of pipe `a`. */
  CLOSES = 6,
  /** It has read from pipe `b` and got `a` bytes, or of all that it wants to write there `a` bytes went in. */
  GOT = 7,
  WROTE = 8,
  /** This thread is about to leave, and does so in the middle of a call when `a` is 1. */
  LEAVES = 9,
  /** It has left, and everybody was called who has to hear of that. */
  LEFT = 10,
}
/** What the simulator saw: `b` bytes went into pipe `a`, or out of it. */
export enum Saw {
  IN = FIRST_OF_PART,
  OUT = FIRST_OF_PART + 1,
  /** The first thread has written down which open file its call keeps. */
  KEEPS = FIRST_OF_PART + 2,
}
