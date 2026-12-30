/**
 * A program changes one of the files that an epoll watches, or reads from it. Its parent, which has the same epoll, waits for news
 * all the while. One of the two may end in the middle of its call. All watches are of one end of a pipe, so they are neighbours on
 * its list.
 */
import type { Checked } from "../../lock/changes.ts"
import type { Ctl } from "../../../../kernel/tables/events.ts"
import { FIRST_OF_PART } from "../calls.ts"

/** When a watch tells that there are bytes. */
export enum Trigger {
  /** Whenever somebody asks. */
  LEVEL = 0,
  /** Once after each write. */
  EDGE = 1,
  /** Once after it was set. */
  ONESHOT = 2,
}
export interface EpollPlan extends Checked {
  /** The program changes no watch, but reads all bytes, so what the watches had to tell is over. */
  readonly reads?: boolean
  readonly how: Ctl
  /** Which of the watches it changes or drops, or the number of the new one. */
  readonly which: number
  readonly old: Trigger.LEVEL | Trigger.EDGE
  /** The one that it adds, or sets anew. */
  readonly now: Trigger
  readonly hasBytes: boolean
  /** The parent has already heard of these bytes. */
  readonly isHeard: boolean
  /** Of so many events the parent wants to hear at most. */
  readonly most: number
  /**
   * Who ends somewhere, and the page undoes or finishes what that one left. A parent that ends wants only one event, see `untold`.
   */
  readonly ends?: typeof PROGRAM | typeof PARENT | undefined
}
export const WATCHES = 3
/** More than there are watches, or bytes. */
export const MOST = 8
/** Both halves of a number have it, so that it shows when one of them is made longer with its sign. */
const TOP_BIT = 2 ** 31
/** Whoever hears of a watch learns this number from it. One that was set anew has another one than before. */
export const oldNumber = (which: number): number => TOP_BIT + which
export const newNumber = (which: number): number => TOP_BIT + 10 + which
/** A program gives 64 bits. These are the upper half, which is never the same as the lower one. */
export const upperHalfOf = (number: number): number => 100 + number
/** Half a number without a sign. Words of shared memory and notes have one. */
export const halfOf = (word: number): number => word >>> 0

/** Who takes part. */
export const [PROGRAM, PARENT, PAGE] = [0, 1, 2] as const
export const ACTORS = 3

export enum N {
  /** The change has answered `a`, or 0 when it was to read and got what there was. */
  CHANGED = 1,
  /** The parent hears from the watch with the number `a` that the events `b` are there. The upper half of its number is `d`. */
  TOLD = 2,
  /** `epoll_wait` has answered `a`. */
  HEARD = 3,
  /** Nothing is left of the program that has ended. */
  BURIED = 4,
  /** Long after everybody else has come to rest, the page is about to write one more byte. */
  WRITES = 5,
}
/** What the simulator saw. */
export enum Saw {
  /** Somebody has changed the word `a` of the epoll or its watches, or how far the pipe is read. */
  WORD = FIRST_OF_PART,
}
