/** The signal comes at each step of the change that makes the child, and that change begins at each step of the sending. */
import type { ThreadSuite } from "../../engine.ts"
import { everyTurnOf, everyTwoTurnsOf } from "../every-turn.ts"
import { type ForkPlan, Role } from "./plan.ts"
import { ForkMoment } from "./rules.ts"
import { PLANS } from "./suite.ts"

const TURNS = {
  plans: PLANS,
  first: Role.FORKER,
  other: Role.SENDER,
  reaches: [ForkMoment.BEFORE, ForkMoment.DURING, ForkMoment.AFTER],
} as const
export const forkSignalSearchesOf = (suite: ThreadSuite<ForkPlan>) => ({
  "every-turn-of-a-signal-in-fork": everyTurnOf(suite, TURNS),
  // This one is long. The other list already finds the planted faults.
  "two-turns-of-a-signal-in-fork": everyTwoTurnsOf(suite, TURNS),
})
