/** Each list has to reach its moment again when a call changes. */
import { WaitFor } from "../../../../kernel/tables/process.ts"
import {
  type Case,
  Policy,
  type Switch,
  type ThreadRunner,
  type ThreadSuite,
} from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { type Reaches, searchInParts, searchOf } from "../../lock/scripted.ts"
import { everyEndOf } from "../every-end.ts"
import { List } from "./mistakes.ts"
import { CHILD, extra, type Family, How, INIT, N, News, Orphan, PARENT } from "./plan.ts"
import { Moment, Order } from "./properties.ts"

const one: Family = {
  isChecked: false,
  codes: [37],
  how: How.EXIT,
  which: WaitFor.Any,
  news: News.DEFAULT,
  poll: false,
  orphan: Orphan.NONE,
  sigwait: false,
  putsOff: false,
  before: 0,
  delay: 0,
}
const lost = { ...one, how: How.LOST, orphan: Orphan.LIVE, news: News.HANDLE }
const stopped = { ...one, how: How.STOP, news: News.HANDLE }
const threads = { ...one, how: How.THREAD }
const putsOff = { ...threads, putsOff: true }
const helper = extra(threads)
const several = { ...one, codes: [17, 49, 251], poll: true }

class Orders extends LockOrders<Family> {
  *family(): Generator<Case<Family>> {
    // The host ignores SIGCHLD too. Catch an unwanted child in wait before it leaks at teardown.
    yield this.caseWith([], { plan: { ...one, news: News.IGNORE } })
    yield this.caseWith([])
    yield this.caseWith([], { plan: { ...one, orphan: Orphan.LIVE, news: News.BLOCK } })
    yield this.caseWith([], { plan: stopped })
    yield this.caseWith([], { plan: { ...several, which: WaitFor.Pid, news: News.HANDLE } })
    yield this.caseWith([], { plan: { ...several, how: How.GROUP, which: WaitFor.Group } })
    // The grandchild ends first. Process 1 sleeps for any child before the child exits.
    yield this.caseWith([], {
      plan: { ...one, orphan: Orphan.ENDED },
      schedule: { policy: Policy.SCRIPT, first: extra(one), switches: [] },
    })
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

  /** SIGCONT comes between the child's look at whether it is stopped and its sleep, or a little before or after. */
  *continuing(): Generator<Case<Family>> {
    this.look([])
    const from = this.noted(CHILD, N.LOOKS)
    const through = this.noted(CHILD, N.RESUMED)
    if (!from || !through) {
      // Let the runner judge the stalled order before trying to derive switches from it.
      yield this.caseWith([])
      return
    }
    for (const { own, step } of this.accessesOf(CHILD, from.step)) {
      if (step > through.step) break
      yield this.caseWith([[CHILD, own, PARENT]])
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

  /** The other thread sleeps until the signal comes. The sender chooses the one that is about to leave, and
   * wakes only that one. If it goes without the signal, the sleeper has to hear of it. In the first orders it
   * holds the signal back while the sender still has the lock. */
  *passing(): Generator<Case<Family>> {
    yield* this.sending()
    this.look([])
    const asleep: Switch = [INIT, this.accessesOf(INIT)[0]!.own, helper]
    this.look([asleep])
    const through = this.noted(helper, N.GONE)!
    for (const { own, step } of this.accessesOf(helper)) {
      if (step > through.step) break
      yield this.caseWith([asleep, [helper, own, INIT]])
    }
  }
}

const shared: Reaches = [Moment.EARLY, Moment.LATE, Order.LEAVING]
const withMask: Reaches = [Order.MASK, ...shared]

export const familySearchesOf = (suite: ThreadSuite<Family>) => ({
  [List.AT_WAIT]: searchOf(
    suite,
    [Moment.SLEPT, Moment.ADOPTED, Moment.RESUMED, Moment.EMPTY, Order.STOPPED, Order.INHERITED],
    (runner) => new Orders(runner, suite, one, PARENT).family(),
  ),
  [List.AFTER_EXIT]: searchOf(suite, [Moment.READY, Order.ZOMBIE], (runner) =>
    new Orders(runner, suite, one, CHILD).afterExit(),
  ),
  [List.BEFORE_SLEEP]: searchOf(
    suite,
    [Order.BETWEEN, Moment.SLEPT, Order.CONTINUED],
    function* (runner) {
      yield* new Orders(runner, suite, one, PARENT).waiting()
      yield* new Orders(runner, suite, stopped, PARENT).continuing()
    },
  ),
  [List.LAST_THREAD]: searchInParts(
    suite,
    [threads, putsOff].map((plan) => ({
      reaches: plan.putsOff ? shared : withMask,
      *casesOf(runner: ThreadRunner<Family>) {
        yield* new Orders(runner, suite, plan, INIT).sending()
        yield* new Orders(runner, suite, plan, helper).blocking()
      },
    })),
  ),
  [List.SIGNAL_WAIT]: searchOf(
    suite,
    [Order.PASSED, Moment.EARLY, Moment.WAITED],
    ...[threads, putsOff].map(
      (plan) => (runner: ThreadRunner<Family>) =>
        new Orders(runner, suite, { ...plan, sigwait: true }, CHILD).passing(),
    ),
  ),
  [List.EXIT]: everyEndOf(suite, {
    plans: [lost],
    first: PARENT,
    mortal: CHILD,
    reaches: [Moment.BURIED, Moment.ADOPTED, Order.CUT],
  }),
})
