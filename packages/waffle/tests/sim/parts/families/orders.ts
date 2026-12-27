/** Each list has to reach its moment again when a call changes. */
import { WaitFor } from "../../../kernel/core.ts"
import type { Case, ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { searchOf } from "../../lock/scripted.ts"
import { everyEndOf } from "../every-end.ts"
import { CHILD, extra, type Family, How, INIT, N, News, PARENT } from "./plan.ts"
import { Moment, Order } from "./properties.ts"

const one: Family = {
  isChecked: false,
  codes: [37],
  how: How.EXIT,
  which: WaitFor.Any,
  news: News.DEFAULT,
  poll: false,
  orphan: false,
  before: 0,
  delay: 0,
}
const lost = { ...one, how: How.LOST, orphan: true }
const threads = { ...one, how: How.THREAD }
const helper = extra(threads)
const several = { ...one, codes: [17, 49, 251], poll: true }

class Orders extends LockOrders<Family> {
  *family(): Generator<Case<Family>> {
    yield this.caseWith([])
    yield this.caseWith([], { plan: { ...one, orphan: true, news: News.BLOCK } })
    yield this.caseWith([], { plan: { ...one, news: News.IGNORE } })
    yield this.caseWith([], { plan: { ...one, how: How.STOP } })
    yield this.caseWith([], { plan: { ...several, which: WaitFor.Pid, news: News.HANDLE } })
    yield this.caseWith([], { plan: { ...several, how: How.GROUP, which: WaitFor.Group } })
  }

  *afterExit(): Generator<Case<Family>> {
    yield this.caseWith([], { plan: { ...one, poll: true } })
    yield this.caseWith([], { plan: { ...one, poll: true, news: News.IGNORE } })
    yield this.caseWith([], { plan: { ...several, which: WaitFor.Pid } })
    // The group has a child to collect already.
    yield this.caseWith([], { plan: { ...several, which: WaitFor.Group } })
  }

  /** The child ends between the answer that says to sleep and the sleep itself. */
  *waiting(): Generator<Case<Family>> {
    yield this.caseWith([])
    this.look([])
    const first = this.notes.find(
      (note) => note.actor === PARENT && note.kind === (N.ASKS as number),
    )!
    const again = this.noted(PARENT, N.ASKS, first.step)!
    for (const { own, step } of this.accessesOf(PARENT, first.step)) {
      if (step > again.step) break
      yield this.caseWith([[PARENT, own, CHILD]])
    }
  }

  /** The send finishes before the last thread blocks, or comes while it blocks or leaves.
   * Also let the thread go on while the sender has the lock and has yet to choose a thread. */
  *blocking(): Generator<Case<Family>> {
    this.look([])
    const through = this.noted(helper, N.GONE)!
    for (const { own, step } of this.accessesOf(helper)) {
      if (step > through.step) break
      yield this.caseWith([[helper, own, INIT]])
    }
  }

  *sending(): Generator<Case<Family>> {
    yield this.caseWith([])
    this.look([])
    const through = this.noted(INIT, N.SENT)!
    for (const { own, step } of this.accessesOf(INIT)) {
      if (step > through.step) break
      yield this.caseWith([[INIT, own, helper]])
    }
  }
}

export const familySearchesOf = (suite: ThreadSuite<Family>) => ({
  "families-at-wait": searchOf(
    suite,
    [Moment.SLEPT, Moment.ADOPTED, Moment.RESUMED, Moment.EMPTY, Order.STOPPED],
    (runner) => new Orders(runner, suite, one, PARENT).family(),
  ),
  "families-after-exit": searchOf(suite, [Moment.READY, Order.ZOMBIE], (runner) =>
    new Orders(runner, suite, one, CHILD).afterExit(),
  ),
  "families-before-sleep": searchOf(suite, [Order.BETWEEN, Moment.SLEPT], (runner) =>
    new Orders(runner, suite, one, PARENT).waiting(),
  ),
  "families-last-thread": searchOf(
    suite,
    [Moment.EARLY, Moment.LATE, Order.MASK, Order.LEAVING],
    function* (runner) {
      yield* new Orders(runner, suite, threads, INIT).sending()
      yield* new Orders(runner, suite, threads, helper).blocking()
    },
  ),
  "families-every-end-of-exit": everyEndOf(suite, {
    plans: [lost],
    first: PARENT,
    mortal: CHILD,
    reaches: [Moment.BURIED, Moment.ADOPTED, Order.CUT],
  }),
})
