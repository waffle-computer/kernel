/** Somebody sends a signal while a thread changes what it holds back: each goes on in the middle of the other one's call. */
import { everyTwoTurnsOf } from "../every-turn.ts"
import { type MaskPlan, Role } from "./plan.ts"
import { MaskMoment } from "./rules.ts"
import { mask } from "./suite.ts"

/** One call to hold the signal back and one to let it in, and nothing between them. */
const planFor = (isSecond: boolean, isCaught: boolean): MaskPlan => ({
  isChecked: false,
  rounds: 1,
  looks: 1,
  isSecond,
  isCaught,
  after: 0,
})

/** The thread goes first, so its calls are over before the signal comes, unless the other one is let in between. */
export const maskSearches = {
  "every-turn-of-a-mask-change": everyTwoTurnsOf(mask, {
    plans: [planFor(false, false), planFor(true, false), planFor(false, true), planFor(true, true)],
    first: Role.HOLDER,
    other: Role.SENDER,
    reaches: [MaskMoment.WAITED, MaskMoment.AT_ONCE],
  }),
}
