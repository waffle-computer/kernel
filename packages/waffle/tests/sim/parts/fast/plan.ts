/** Workers that copy and close a descriptor again and again with the fast calls, and a page that ends the first of them. */
import type { Checked } from "../../lock/changes.ts"

export interface FastPlan extends Checked {
  readonly workers: number
  /** How often each of them copies the descriptor and closes the copy. */
  readonly times: number
  /** Steps of the page before it ends the first Worker. */
  readonly after: number
}
export const VICTIM = 0
export const pageOf = ({ workers }: FastPlan): number => workers

export enum N {
  /** Copying has answered the descriptor `a`, or minus an errno. */
  COPIED = 1,
  /** Closing has answered `a`. */
  CLOSED = 2,
  /** A Worker heard that it has to stop. */
  STOPPED = 3,
  /** Nothing is left of the first Worker. The page has undone `a` words of its last call. */
  BURIED = 4,
}
/** The descriptor that each program copies, and the one that the copy gets. */
export const [PIPE, COPY] = [0, 5] as const
