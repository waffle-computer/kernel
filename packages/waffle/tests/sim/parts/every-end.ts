/** Lists of orders in which one actor ends before each of its accesses. */
import type { Access, Case, Pause, ThreadRunner, ThreadSuite } from "../engine.ts"
import { type Reaches, Scripted, type Search, searchOf } from "../lock/scripted.ts"

class EveryEnd<Plan> extends Scripted<Plan> {
  *endsOf(
    plan: Plan,
    mortal: number,
    lateMs: number,
    others: readonly Pause[],
  ): Generator<Case<Plan>> {
    const pauses = Array.from(others)
    const steps = () => this.stepsOf(mortal, { plan, pauses })
    if (lateMs > 0) pauses.push([mortal, steps()[0]!.own, lateMs])
    for (const { own } of steps())
      yield this.caseWith([], { plan, pauses, deaths: [[mortal, own]] })
  }
  private stepsOf(actor: number, more: Partial<Case<Plan>>): readonly Access[] {
    this.run(this.caseWith([], more))
    return Array.from(this.accesses()).filter((access) => access.actor === actor)
  }
}
interface Ends<Plan> {
  readonly plans: readonly [Plan, ...Plan[]]
  /** Who ends, and who goes first and on until it has to wait. */
  readonly mortal: number
  readonly first: number
  /** So long the one that ends stands still at first, and the others go before it. */
  readonly lateMs?: number
  /** Who else stands still, and where. */
  readonly pauses?: readonly Pause[]
  /** What at least one of the orders must have come to, for each plan. */
  readonly reaches: Reaches
}
export const everyEndOf = <Plan>(
  suite: ThreadSuite<Plan>,
  { plans, mortal, first, lateMs = 0, pauses = [], reaches }: Ends<Plan>,
): Search =>
  searchOf(
    suite,
    reaches,
    ...plans.map(
      (plan) => (runner: ThreadRunner<Plan>) =>
        new EveryEnd(runner, suite, plan, first).endsOf(plan, mortal, lateMs, pauses),
    ),
  )
