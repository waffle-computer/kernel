/** The descriptor changes at each access of a call, and the call goes on at each access of that change. */
import type { ThreadRunner, ThreadSuite } from "../../engine.ts"
import { searchOf } from "../../lock/scripted.ts"
import { EveryTurn } from "../every-turn.ts"
import { CALLER, HELPER, type KeptPlan, Place } from "./plan.ts"
import { KeptMoment } from "./rules.ts"

/** The other process comes late, so the first call has to wait with its file. */
const reading: KeptPlan = {
  isChecked: false,
  reads: true,
  calls: [5000, 1],
  moves: [{ to: Place.SECOND, afterMs: 0 }],
  exits: [false, false],
  far: [8000, 1],
  farAfterMs: 1,
}
/** More than one step brings, so the core in Rust shows where it is. */
const readingLong: KeptPlan = { ...reading, calls: [20_000, 1], far: [12_000, 1] }
const writing: KeptPlan = {
  ...reading,
  reads: false,
  calls: [8000, 1],
  moves: [{ to: Place.NOWHERE, afterMs: 0 }],
}

/** Whichever core the suite has. */
export const keptFileSearchesOf = (suite: ThreadSuite<KeptPlan>) => ({
  // A part for each of the plans, because each has to come to that.
  "every-turn-of-a-kept-file": searchOf(
    suite,
    [KeptMoment.WENT_ON],
    ...[reading, readingLong, writing].map(
      (plan) => (runner: ThreadRunner<KeptPlan>) =>
        new EveryTurn(runner, suite, plan, CALLER).turnsOf(plan, CALLER, HELPER),
    ),
  ),
})
