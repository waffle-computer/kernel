/** The descriptor changes at each access of a call, and the call goes on at each access of that change. */
import type { ThreadSuite } from "../../engine.ts"
import { everyTurnOf } from "../every-turn.ts"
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
const writing: KeptPlan = {
  ...reading,
  reads: false,
  calls: [8000, 1],
  moves: [{ to: Place.NOWHERE, afterMs: 0 }],
}

/** Whichever core the suite has. */
export const keptFileSearchesOf = (suite: ThreadSuite<KeptPlan>) => ({
  "every-turn-of-a-kept-file": everyTurnOf(suite, {
    plans: [reading, writing],
    first: CALLER,
    other: HELPER,
    reaches: [KeptMoment.WENT_ON],
  }),
})
