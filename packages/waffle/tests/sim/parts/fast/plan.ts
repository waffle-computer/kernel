/** Workers that copy and close a descriptor again and again with the fast calls, and a page that ends the first of them, or all. */
import type { Checked } from "../../lock/changes.ts"
import type { Tidies } from "../../lock/tidy.ts"
import { FIRST_OF_PART } from "../calls.ts"

/** The calls of a Worker break down in one round, before that access of it. What tidies up may be cut off too. */
export interface Cut {
  readonly worker: number
  readonly round: number
  readonly steps: number
  readonly again?: number | undefined
}
export interface FastPlan extends Checked, Tidies {
  readonly workers: number
  /** How often each of them copies the descriptor and closes the copy. */
  readonly times: number
  /** Steps of the page before it ends the first Worker. */
  readonly after: number
  /** The page gives up the whole system instead. */
  readonly givesUp?: boolean | undefined
  /** After its fast calls each Worker takes the lock with an ordinary one. */
  readonly isMixed?: boolean | undefined
  readonly cut?: Cut | undefined
  /** The browser stops the code of an ended Worker with an error, and what tidies up may make so many accesses more. */
  readonly goesOn?: number | undefined
}
export const VICTIM = 0
export const pageOf = ({ workers }: FastPlan): number => workers
/** The first row belongs to the page's own process, the next ones to the Workers' in turn. */
export const PAGES_ROW = 0
export const rowOfWorker = (worker: number): number => 1 + worker

export enum N {
  /** Copying has answered the descriptor `a`, or minus an errno. */
  COPIED = 1,
  /** Closing has answered `a`. */
  CLOSED = 2,
  /** A Worker heard that it has to stop. */
  STOPPED = 3,
  /** Nothing is left of the first Worker. The page has undone `a` words of its last call. */
  BURIED = 4,
  /** The page has told every Worker to stop, and given the lock back. */
  GIVEN_UP = 5,
  /** It asks whether it was told to stop, before it tidies up after a broken call. */
  ASKS = 6,
  TIDIED = 7,
}
/** What the simulator saw. */
export enum Saw {
  /**
   * `actor` has noted `a` changes at once, before it makes the first of them. Only the calls that take the lock by themselves do
   * that. The kernel's general way notes one change after the other.
   */
  AT_ONCE = FIRST_OF_PART,
  /** The copy of the process in row `a` names the open file `b` from now on. */
  NAMES = FIRST_OF_PART + 1,
}
/** So many words does each of the two calls change when it takes the lock by itself. That tells them apart. */
export enum ByItself {
  CLOSE = 2,
  COPY = 3,
}
/** The descriptor that each program copies, and the one that the copy gets. */
export const [PIPE, COPY] = [0, 5] as const
