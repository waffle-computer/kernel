/** Lists of orders in which one actor ends before each of its accesses. */
import type { Case, Pause, ThreadRunner, ThreadSuite } from "../engine.ts"
import { type Reaches, Scripted, type Search, searchOf } from "../lock/scripted.ts"

class EveryEnd<Plan> extends Scripted<Plan> {
  *endsOf(plan: Plan, mortal: number, pauses: readonly Pause[]): Generator<Case<Plan>> {
    this.run(this.caseWith([], { plan, pauses }))
    const steps = Array.from(this.accesses()).filter(({ actor }) => actor === mortal)
    for (const { own } of steps) yield this.caseWith([], { plan, pauses, deaths: [[mortal, own]] })
  }
}
interface Ends<Plan> {
  readonly plans: readonly [Plan, ...Plan[]]
  /** Who ends, and who goes first and on until it has to wait. */
  readonly mortal: number
  readonly first: number
  /** Who stands still meanwhile. */
  readonly pauses?: readonly Pause[]
  /** What at least one of the orders must have come to. */
  readonly reaches: Reaches
}
export const everyEndOf = <Plan>(
  suite: ThreadSuite<Plan>,
  { plans, mortal, first, pauses = [], reaches }: Ends<Plan>,
): Search =>
  searchOf(suite, reaches, function* (runner: ThreadRunner<Plan>) {
    const ends = new EveryEnd(runner, suite, plans[0], first)
    for (const plan of plans) yield* ends.endsOf(plan, mortal, pauses)
  })
