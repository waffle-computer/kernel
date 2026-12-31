/** The lists of orders for Workers that are ended. */
import type { ThreadRunner, ThreadSuite } from "../../engine.ts"
import { FROM_STOPPED } from "../properties.ts"
import { searchOf } from "../scripted.ts"
import {
  bothPlan,
  EndsAfterStop,
  FreesAfterStop,
  seeksAfterStop,
  stopPlan,
  TidiesAfterLastWin,
} from "./after-the-end.ts"
import { GetsLate, holderRests } from "./gets-late.ts"
import { DeadOwner, ownerDies, TidyOwner } from "./dead-owner.ts"
import { LastWins, LeavesForGood, plan } from "./last-wins.ts"
import { type LivesPlan, PAGE } from "./plan.ts"
import {
  BROKEN_AFTER_STOP,
  ENDED_INSIDE,
  GOT_LATE,
  LEFT_FOR_GOOD,
  LEFT_TO_PAGE,
  LivesMoment,
} from "./rules.ts"
import { lockLives } from "./suite.ts"

type Runner = ThreadRunner<LivesPlan>
/** With the kernel's own checks and without them. */
const plans: readonly LivesPlan[] = [bothPlan, stopPlan].flatMap((whole) =>
  [false, true].map((isChecked) => ({ ...whole, isChecked })),
)
/** Also with a Worker that asks whether it was told to stop before it tidies up. */
const tidyPlans = plans.concat(plans.map((whole) => ({ ...whole, asks: true })))
/** Whichever core the suite has. */
export const livesSearchesOf = (suite: ThreadSuite<LivesPlan>) => ({
  "last-win": searchOf(suite, [FROM_STOPPED, LivesMoment.HEARD, LEFT_FOR_GOOD], function* (runner) {
    yield* new LeavesForGood(runner, suite, plan, PAGE).all()
    yield* new LastWins(runner, suite, plan, PAGE).all()
  }),
  "page-gets-the-lock-late": searchOf(suite, [GOT_LATE], (runner) =>
    new GetsLate(runner, suite, holderRests, PAGE).all(),
  ),
  "owner-of-the-lock-dies": searchOf(suite, [LivesMoment.UNDONE], (runner) =>
    new DeadOwner(runner, suite, ownerDies, PAGE).all(),
  ),
  "owner-of-the-lock-tidies-up": searchOf(suite, [ENDED_INSIDE], (runner) =>
    new TidyOwner(runner, suite, ownerDies, PAGE).all(),
  ),
  "tidies-after-last-win": searchOf(
    suite,
    [FROM_STOPPED, BROKEN_AFTER_STOP],
    ...tidyPlans.map(
      (whole) => (runner: Runner) => new TidiesAfterLastWin(runner, suite, whole).all(),
    ),
  ),
  "frees-after-stop": searchOf(
    suite,
    [LivesMoment.HEARD_FREEING],
    ...plans.map((whole) => (runner: Runner) => new FreesAfterStop(runner, suite, whole).all()),
  ),
  "seeks-after-stop": searchOf(
    suite,
    [LivesMoment.HEARD],
    ...plans.map((whole) => (runner: Runner) => seeksAfterStop(runner, suite, whole)),
  ),
})
/** With the core in TypeScript, what brings a program takes the lock only after the change does, so nothing hears it before that one. */
export const livesSearchesOfRust = (suite: ThreadSuite<LivesPlan>) => ({
  "ends-after-stop": searchOf(suite, [LEFT_TO_PAGE, FROM_STOPPED], function* (runner) {
    for (const asks of [false, true])
      yield* new EndsAfterStop(runner, suite, { ...plan, asks }).all()
  }),
})
export const livesSearches = livesSearchesOf(lockLives)
