/** Lists of orders in which one actor ends before each of its accesses. */
import type { Case, ThreadRunner, ThreadSuite } from "../engine.ts"
import { type Reaches, Scripted, type Search, searchOf } from "../lock/scripted.ts"

class EveryEnd<Plan> extends Scripted<Plan> {
  *endsOf(plan: Plan, mortal: number): Generator<Case<Plan>> {
    this.run(this.caseWith([], { plan }))
    const steps = Array.from(this.accesses()).filter(({ actor }) => actor === mortal)
    for (const { own } of steps) yield this.caseWith([], { plan, deaths: [[mortal, own]] })
  }
}
interface Ends<Plan> {
  readonly plans: readonly [Plan, ...Plan[]]
  /** Who ends, and who goes first and on until it has to wait. */
  readonly mortal: number
  readonly first: number
  /** What at least one of the orders must have come to, for each plan. */
  readonly reaches: Reaches
}
export const everyEndOf = <Plan>(
  suite: ThreadSuite<Plan>,
  { plans, mortal, first, reaches }: Ends<Plan>,
): Search =>
  searchOf(
    suite,
    reaches,
    ...plans.map(
      (plan) => (runner: ThreadRunner<Plan>) =>
        new EveryEnd(runner, suite, plan, first).endsOf(plan, mortal),
    ),
  )
