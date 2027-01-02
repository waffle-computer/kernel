/** The signal comes at each step of the change that makes the child, and that change begins at each step of the sending. */
import type { ThreadSuite } from "../../engine.ts"
import type { Reaches } from "../../lock/scripted.ts"
import { everyTurnOf, everyTwoTurnsOf } from "../every-turn.ts"
import { type ForkPlan, Role } from "./plan.ts"
import { ForkMoment } from "./rules.ts"
import { PLANS } from "./suite.ts"

/** `posix_spawn` makes a child with a group of its own in one change, so no signal comes in the middle of that. */
const reachesOf = ({ isApart }: ForkPlan): Reaches =>
  isApart
    ? [ForkMoment.BEFORE, ForkMoment.AFTER]
    : [ForkMoment.BEFORE, ForkMoment.DURING, ForkMoment.AFTER]
const TURNS = {
  turns: PLANS.map((plan) => ({ plan, reaches: reachesOf(plan) })),
  first: Role.FORKER,
  other: Role.SENDER,
} as const
export const forkSignalSearchesOf = (suite: ThreadSuite<ForkPlan>) => ({
  "every-turn-of-a-signal-in-fork": everyTurnOf(suite, TURNS),
  // This one is long. The other list already finds the planted faults.
  "two-turns-of-a-signal-in-fork": everyTwoTurnsOf(suite, TURNS),
})
