/** What Workers and the page do with the lock, and what they say about it. */

import type { Checked } from "../changes.ts"

/** How a call of the page gets the lock, and how it ends. */
export enum Call {
  /** A change of the page's own. It gives up when the plan says so. */
  CHANGE = 1,
  /** A call to files. */
  FILE = 2,
  /** The same, and it throws once it has the lock. */
  THROWS = 3,
  /** A change that is of no use any more after the first look. */
  POINTLESS = 4,
  /** It looks whether the lock is free, and does the same again until it is. So the page learns what happened to files and sockets. */
  LOOKS = 5,
}
export interface PageCall {
  readonly what: Call
  readonly limitMs?: number | undefined
}
/** The page ends a Worker: it tells it to stop first, or doesn't. */
export interface End {
  readonly who: number
  readonly isTold: boolean
  readonly afterMs: number
}
/** After it has asked so many times, the page has something else to do for so long. */
interface Busy {
  readonly asks: number
  readonly ms: number
}
export interface TurnsPlan extends Checked {
  /** Each takes the lock again and again, and steps aside after each time. */
  readonly writers: number
  readonly steps: number
  /** Each wants the lock so many times, and does something else for so many steps in between. */
  readonly waiters: number
  readonly times: number
  readonly rests: number
  /** So many steps in the middle of each change of theirs, so that others fall asleep meanwhile. */
  readonly inside: number
  /** The page makes all of them at once, and then the same again. */
  readonly calls: readonly PageCall[]
  readonly rounds: number
  readonly busy?: Busy | undefined
  readonly end?: End | undefined
  /** This Worker may end by itself, and the page finds that out. */
  readonly lost?: number | undefined
}
/** The page comes after all Workers. */
export const pageOf = ({ writers, waiters }: TurnsPlan): number => writers + waiters
/** Whether the page may leave without the lock. */
export const mayGiveUp = ({ what, limitMs }: PageCall): boolean =>
  what === Call.POINTLESS || (what === Call.CHANGE && limitMs !== undefined)

export enum N {
  /** It has the lock, and begins and ends a change. */
  ENTER = 1,
  LEAVE = 2,
  /** What the two words were, when they differed. */
  TORN = 3,
  /** A Worker has learned that it was told to stop. */
  RETIRED = 4,
  /** The page has the lock of the ended actor `a`, and has undone half a change if `b` is 1. Then it has told everybody. */
  RECOVERED = 5,
  TOLD_ALL = 6,
  /** A writer steps aside, and goes on. */
  ASIDE = 7,
  ON = 8,
  /** Call `a` of the page begins, and whether it may give up. Then it is over, and whether it had the lock. */
  CALLS = 9,
  OVER = 10,
  /** The page has found the lock taken and is about to say so, and it has done that. */
  ASKS = 11,
  ASKED = 12,
  /** A Worker is about to take the lock. */
  WANTS = 13,
}
