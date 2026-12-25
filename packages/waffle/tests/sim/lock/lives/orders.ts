/** The lists of orders for Workers that are ended. */
import type { ThreadRunner, ThreadSuite } from "../../engine.ts"
import { FROM_STOPPED } from "../properties.ts"
import { searchOf } from "../scripted.ts"
import {
  bothPlan,
  FreesAfterStop,
  LoadsAfterStop,
  stopPlan,
  TidiesAfterLastWin,
} from "./after-the-end.ts"
import { LastWins, plan } from "./last-wins.ts"
import { type LivesPlan, PAGE } from "./plan.ts"
import { BROKEN_AFTER_STOP, LivesMoment } from "./rules.ts"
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
  "last-win": searchOf(suite, [FROM_STOPPED, LivesMoment.HEARD], (runner) =>
    new LastWins(runner, suite, plan, PAGE).all(),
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
  "loads-after-stop": searchOf(
    suite,
    [LivesMoment.HEARD],
    ...plans.map((whole) => (runner: Runner) => new LoadsAfterStop(runner, suite, whole).all()),
  ),
})
export const livesSearches = livesSearchesOf(lockLives)
