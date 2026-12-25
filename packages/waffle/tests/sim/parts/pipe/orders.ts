/** A writer and a reader of one pipe: each goes on in the middle of the other one's calls. */
import { AT } from "../../lock/tables.ts"
import { everyTurnOf, everyTwoTurnsOf } from "../every-turn.ts"
import { type PipePlan, readerOf } from "./plan.ts"
import { PipeMoment } from "./rules.ts"
import { pipe } from "./suite.ts"

const planFor = (writes: readonly number[]): PipePlan => ({
  isChecked: false,
  writes: [writes],
  reads: [1000],
  free: AT.blocks,
  borrows: 0,
})
const plan = planFor([])
/** The reader goes first, so it finds nothing and is about to sleep when the byte comes, or the end. */
const turns = {
  plans: [plan, planFor([1])],
  first: readerOf(plan, 0),
  other: 0,
  reaches: [PipeMoment.EMPTY],
} as const
export const pipeSearches = {
  "every-turn-of-a-pipe": everyTurnOf(pipe, turns),
  "every-two-turns-of-a-pipe": everyTwoTurnsOf(pipe, turns),
}
