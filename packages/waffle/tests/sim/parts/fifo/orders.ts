/** A visit short enough for the waiting program to miss all of it. */
import { Access } from "../../../../kernel/tables/layout.ts"
import type { Case, ThreadRunner, ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { searchOf } from "../../lock/scripted.ts"
import { BOTH, type FifoPlan, FIRST, N, type Visit } from "./plan.ts"
import { FifoMoment as Moment } from "./properties.ts"

const [OTHER, WRITER] = [1, 2] as const
const reader: Visit = { access: Access.Read, nonblock: false, io: true }
const writer: Visit = { ...reader, access: Access.Write }
const both: Visit = { ...reader, access: BOTH }
const tries = (visit: Visit): Visit => ({ ...visit, nonblock: true })
const together = (...programs: Visit[][]): FifoPlan => ({ programs, isChecked: false })
const reading = together([reader], [tries(writer)])
const writing = together([writer], [tries(reader)])
const interrupt: FifoPlan = { ...together([reader], []), interrupt: true }
const replaced = together([reader], [{ ...tries(reader), replace: true }], [writer])

class Orders extends LockOrders<FifoPlan> {
  *visits(): Generator<Case<FifoPlan>> {
    for (const plan of [
      reading,
      writing,
      together([reader], [tries(both)]),
      together([writer], [tries(both)]),
      together([reader], [{ ...writer, io: false }]),
      interrupt,
      together([tries(writer)]),
      together([tries(reader)]),
      together([both, tries(both)]),
    ])
      yield this.caseWith([], { plan })
    // The first reader sleeps. Another one removes the name, makes a FIFO and opens it.
    // A writer opens and closes that one while its reader still has the descriptor.
    this.look([], { plan: replaced })
    const opened = this.noted(OTHER, N.OPENED)!
    const beforeRead = this.accessesOf(OTHER, opened.step)[0]!
    yield this.caseWith([[OTHER, beforeRead.own, WRITER]], { plan: replaced })
  }

  /** Include both halves of the call and the return from sleep. Each order has one switch or one death. */
  *during(plan: FifoPlan, victim?: number): Generator<Case<FifoPlan>> {
    // Check the uninterrupted run first. A missed wake can leave it without an OPENED note.
    yield this.caseWith([], { plan })
    const who = victim ?? FIRST
    this.look([], { plan })
    const begins = this.notes.find(
      (note) => note.actor === who && note.kind === (N.OPENS as number),
    )!
    const through = this.noted(who, N.OPENED)!
    for (const { own, step } of this.accessesOf(who, begins.step)) {
      if (step > through.step) break
      if (victim === undefined) yield this.caseWith([[FIRST, own, OTHER]], { plan })
      else yield this.caseWith([], { plan: { ...plan, ends: victim }, deaths: [[victim, own]] })
    }
  }
}

export const fifoSearchesOf = (suite: ThreadSuite<FifoPlan>) => ({
  "short-visits-to-a-fifo": searchOf(
    suite,
    [
      Moment.REPLACED,
      Moment.ALONE,
      Moment.INTERRUPTED,
      Moment.DATA,
      Moment.BROKEN,
      Moment.EOF,
      Moment.NO_READER,
      Moment.REOPEN,
    ],
    (runner) => new Orders(runner, suite, reading, FIRST).visits(),
  ),
  "every-turn-of-a-fifo-open": searchOf(
    suite,
    [Moment.LEFT, Moment.ALONE],
    ...[reading, writing].map(
      (plan) => (runner: ThreadRunner<FifoPlan>) =>
        new Orders(runner, suite, plan, FIRST).during(plan),
    ),
  ),
  "every-end-of-a-fifo-open": searchOf(
    suite,
    [Moment.DIED],
    ...[reading, writing].flatMap((plan) =>
      [FIRST, OTHER].map(
        (victim) => (runner: ThreadRunner<FifoPlan>) =>
          new Orders(runner, suite, plan, FIRST).during(plan, victim),
      ),
    ),
  ),
})
