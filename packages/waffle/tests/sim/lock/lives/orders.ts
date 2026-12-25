/** The lists of orders for Workers that are ended. */
import { FROM_STOPPED } from "../properties.ts"
import type { ThreadSuite } from "../../engine.ts"
import { searchOf } from "../scripted.ts"
import { bothPlan, FreesAfterStop, stopPlan, TidiesAfterLastWin } from "./after-the-end.ts"
import { LastWins, plan } from "./last-wins.ts"
import { type LivesPlan, PAGE } from "./plan.ts"
import { LivesMoment } from "./rules.ts"
import { lockLives } from "./suite.ts"

/** With the kernel's own checks and without them. */
function* plans(): Generator<LivesPlan> {
  for (const whole of [bothPlan, stopPlan])
    for (const isChecked of [false, true]) yield { ...whole, isChecked }
}
/** Whichever core the suite has. */
export const livesSearchesOf = (suite: ThreadSuite<LivesPlan>) => ({
  "last-win": searchOf(suite, [FROM_STOPPED, LivesMoment.HEARD], (runner) =>
    new LastWins(runner, suite, plan, PAGE).all(),
  ),
  "tidies-after-last-win": searchOf(suite, [FROM_STOPPED], function* (runner) {
    for (const whole of plans()) yield* new TidiesAfterLastWin(runner, suite, whole).all()
  }),
  "frees-after-stop": searchOf(suite, [LivesMoment.HEARD_FREEING], function* (runner) {
    for (const whole of plans()) yield* new FreesAfterStop(runner, suite, whole).all()
  }),
})
export const livesSearches = livesSearchesOf(lockLives)
