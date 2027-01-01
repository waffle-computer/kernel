/** Somebody sends a signal while a thread changes what it holds back: each goes on in the middle of the other one's call. */
import type { Case, ThreadSuite } from "../../engine.ts"
import { searchOf } from "../../lock/scripted.ts"
import { allReach, EveryTurn, everyTwoTurnsOf } from "../every-turn.ts"
import { type MaskPlan, N, Role } from "./plan.ts"
import { MaskMoment } from "./rules.ts"

/** One call to hold the signal back and one to let it in, and nothing between them. */
const planFor = (isSecond: boolean, isCaught: boolean): MaskPlan => ({
  isChecked: false,
  rounds: 1,
  looks: 1,
  rests: 0,
  isSecond,
  isCaught,
  after: 0,
})

/**
 * The sending begins in the middle of the call that holds the signal back, and that call ends in the middle of the sending. Then
 * the signal goes on, while the thread holds it back.
 */
class WhileHeld extends EveryTurn<MaskPlan> {
  *all(plan: MaskPlan): Generator<Case<MaskPlan>> {
    for (const script of this.twoTurnsOf(plan, Role.HOLDER, Role.SENDER)) {
      const { notes } = this.run(this.caseWith(script, { plan }))
      const holds = notes.find(({ kind }) => kind === N.HOLDS)
      // The signal came before that call, and has ended the thread.
      if (!holds) continue
      const next = Array.from(this.accesses()).find(
        ({ actor, step }) => actor === Role.HOLDER && step > holds.step,
      )!
      // From here on the call was over before the sending began.
      if (script[0]![1] >= next.own) return
      yield this.caseWith(script.concat([[Role.HOLDER, next.own, Role.SENDER]]), { plan })
    }
  }
}
const alone = planFor(false, false)

/** The thread goes first, so its calls are over before the signal comes, unless the other one is let in between. */
export const maskSearchesOf = (suite: ThreadSuite<MaskPlan>) => ({
  "every-turn-of-a-mask-change": everyTwoTurnsOf(suite, {
    turns: allReach(
      [alone, planFor(true, false), planFor(false, true), planFor(true, true)],
      MaskMoment.WAITED,
      MaskMoment.AT_ONCE,
    ),
    first: Role.HOLDER,
    other: Role.SENDER,
  }),
  "sent-while-it-is-held-back": searchOf(suite, [MaskMoment.WAITED], (runner) =>
    new WhileHeld(runner, suite, alone, Role.HOLDER).all(alone),
  ),
})
