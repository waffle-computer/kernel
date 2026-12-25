/** The lists of orders for Workers that are ended. */
import type { ThreadRunner } from "../../engine.ts"
import { FROM_STOPPED } from "../properties.ts"
import { searchOf } from "../scripted.ts"
import { bothPlan, FreesAfterStop, stopPlan, TidiesAfterLastWin } from "./after-the-end.ts"
import { LastWins, plan } from "./last-wins.ts"
import { type LivesPlan, PAGE } from "./plan.ts"
import { BROKEN_AFTER_STOP, LivesMoment } from "./rules.ts"
import { lockLives } from "./suite.ts"

/** With the kernel's own checks and without them. */
const plans: readonly LivesPlan[] = [bothPlan, stopPlan].flatMap((whole) =>
  [false, true].map((isChecked) => ({ ...whole, isChecked })),
)
/** Also with a Worker that asks whether it was told to stop before it tidies up. */
const tidyPlans = plans.concat(plans.map((whole) => ({ ...whole, asks: true })))
export const livesSearches = {
  "last-win": searchOf(lockLives, [FROM_STOPPED, LivesMoment.HEARD], (runner) =>
    new LastWins(runner, lockLives, plan, PAGE).all(),
  ),
  "tidies-after-last-win": searchOf(
    lockLives,
    [FROM_STOPPED, BROKEN_AFTER_STOP],
    ...tidyPlans.map(
      (whole) => (runner: ThreadRunner<LivesPlan>) => new TidiesAfterLastWin(runner, whole).all(),
    ),
  ),
  "frees-after-stop": searchOf(
    lockLives,
    [LivesMoment.HEARD_FREEING],
    ...plans.map(
      (whole) => (runner: ThreadRunner<LivesPlan>) => new FreesAfterStop(runner, whole).all(),
    ),
  ),
}
