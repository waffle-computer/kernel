/** Process 1, its child, and that child's family. Each actor has its own Worker. */
import { Signal } from "../../../../kernel/tables/layout.ts"
import type { WaitFor } from "../../../../kernel/tables/process.ts"
import type { Checked } from "../../lock/changes.ts"
import { FIRST_OF_PART } from "../calls.ts"

export const [INIT, PARENT, CHILD] = [0, 1, 2] as const
export const MOST = 3
export const slotOf = (actor: number): number => actor + 1
export const CAUGHT = Signal.INT
export enum How {
  EXIT,
  SIGNAL,
  GROUP,
  STOP,
  THREAD,
  LOST,
}
export enum News {
  DEFAULT,
  HANDLE,
  BLOCK,
  IGNORE,
}
/** When process 1 inherits the grandchild. */
export enum Orphan {
  NONE,
  LIVE,
  ENDED,
}
export interface Family extends Checked {
  readonly codes: readonly number[]
  readonly how: How
  readonly news: News
  readonly which: WaitFor
  readonly poll: boolean
  readonly orphan: Orphan
  /** With two threads: the one that stays sleeps until the signal comes, as in `sigwait`, and does not let it in later. */
  readonly sigwait: boolean
  /** The one that leaves puts off all signals, as the C library does, and does not change its mask. */
  readonly putsOff: boolean
  /** Steps before the parent asks and before process 1 sends its signal. */
  readonly before: number
  readonly delay: number
}
/** With siblings, an exit could supply the SIGCHLD missing from a stop or continue. */
export const separateReports = (plan: Family): boolean =>
  plan.how === How.STOP && plan.news === News.HANDLE && plan.codes.length === 1
export const extra = (plan: Family): number => CHILD + plan.codes.length
export const pageOf = (plan: Family): number =>
  extra(plan) + Number(plan.orphan !== Orphan.NONE || plan.how === How.THREAD)
export const actorsOf = (plan: Family): number => pageOf(plan) + Number(plan.how === How.LOST)
export const children = (plan: Family): number[] => plan.codes.map((_, i) => CHILD + i)
/** With three children one is outside the group. */
export const inGroup = (actor: number): boolean => actor === CHILD || actor === CHILD + 1

export enum N {
  /** A single try. Which children, which events, and whether the call can sleep. */
  ASKS = 1,
  ANSWER,
  ENDS,
  GONE,
  BURIED,
  SEND,
  SENT,
  BLOCK,
  BLOCKED,
  UNBLOCK,
  HANDLED,
  /** The child is about to look whether it is still stopped. */
  LOOKS,
  RESUMED,
}
export enum Saw {
  MASK = FIRST_OF_PART,
  STOPPED = FIRST_OF_PART + 1,
  STATE = FIRST_OF_PART + 2,
  WOKE = FIRST_OF_PART + 3,
}
