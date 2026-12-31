/** A program ends or goes on in the middle of a change while the disk Worker looks, and then somebody else changes something for good. */
import type { Access, Case, Switch, ThreadRunner, ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { type Search, searchOf } from "../../lock/scripted.ts"
import { Act, actorOf, diskOf, N, PAGE, type RestPlan, type Writer } from "./plan.ts"
import { RestMoment as Moment } from "./properties.ts"

const [FIRST, SECOND] = [actorOf(0), actorOf(1)] as const
/** By then the page has heard all that the disk Worker says of the first program. */
const LATER_MS = 20
const at = (afterMs: number, ...acts: Act[]): Writer => ({ acts, afterMs })
const planOf = (more: Partial<RestPlan>, ...writers: Writer[]): RestPlan => ({
  isChecked: false,
  writers,
  ends: [],
  hearsAfterMs: 0,
  ...more,
})
const lasting = [Act.WRITE, Act.CHMOD, Act.REMOVE] as const
const IN_LINE = { wantsAfterMs: 0 } as const
/** The second program writes when the first one is gone. */
const lost = (act: Act, more: Partial<RestPlan> = {}): RestPlan =>
  planOf({ ends: [0], ...more }, at(0, act), at(LATER_MS, Act.WRITE))

class RestOrders extends LockOrders<RestPlan> {
  /** The accesses of `who` from the beginning of its act until that is over. It is the first one of its kind after step `after`. */
  private between(who: number, from: N, to: N, after = 0): readonly Access[] {
    const [first, last] = [this.noted(who, from, after)!, this.noted(who, to, after)!]
    return this.accessesOf(who, first.step).filter(({ step }) => step <= last.step)
  }
  private during(who: number, plan: RestPlan, from = N.CHANGES, to = N.CHANGED): readonly Access[] {
    this.look([], { plan })
    return this.between(who, from, to)
  }
  /** The first program ends before each access of its second act, and the disk Worker sleeps since the first one. */
  *endsLater(plan: RestPlan): Generator<Case<RestPlan>> {
    this.look([], { plan })
    const accesses = this.between(FIRST, N.CHANGES, N.CHANGED, this.noted(FIRST, N.CHANGED)!.step)
    const script: Switch[] = [[FIRST, accesses[0]!.own, diskOf(plan)]]
    for (const { own } of accesses) yield this.caseWith(script, { plan, deaths: [[FIRST, own]] })
  }
  /** The first program ends before each access of its act, just when the disk Worker looks. */
  *ends(plan: RestPlan): Generator<Case<RestPlan>> {
    yield* this.each(plan, (own) => ({ deaths: [[FIRST, own]] }))
  }
  /** It doesn't end, and only stands still there. */
  *looks(plan: RestPlan): Generator<Case<RestPlan>> {
    yield this.caseWith([], { plan })
    yield* this.each(plan, () => ({}))
  }
  private *each(
    plan: RestPlan,
    more: (own: number) => Partial<Case<RestPlan>>,
  ): Generator<Case<RestPlan>> {
    const disk = diskOf(plan)
    for (const { own } of this.during(FIRST, plan))
      yield this.caseWith([[FIRST, own, disk]], { plan, ...more(own) })
  }
  /** The second program goes on before each access of a page that is left and looks. */
  *leaves(plan: RestPlan): Generator<Case<RestPlan>> {
    for (const { own } of this.during(PAGE, plan, N.LEAVES, N.LEFT)) {
      const script: Switch[] = [[PAGE, own, SECOND]]
      yield this.caseWith(script, { plan })
    }
  }
}
type Make = (orders: RestOrders, plan: RestPlan) => Iterable<Case<RestPlan>>

export function restSearchesOf(suite: ThreadSuite<RestPlan>) {
  const parts = (plans: readonly RestPlan[], make: Make) =>
    plans.map(
      (plan) => (runner: ThreadRunner<RestPlan>) =>
        make(new RestOrders(runner, suite, plan, FIRST), plan),
    )
  return {
    "every-end-of-a-change-as-the-disk-looks": searchOf(
      suite,
      [Moment.MIDDLE, Moment.TAKEN_BACK, Moment.NOTED],
      ...parts(
        lasting.map((act) => lost(act)),
        (orders, plan) => orders.ends(plan),
      ),
    ),
    "every-end-of-a-change-as-the-disk-looks-in-line": searchOf(
      suite,
      [Moment.TAKEN_BACK, Moment.NOTED],
      ...parts(
        lasting.map((act) => lost(act, IN_LINE)),
        (orders, plan) => orders.ends(plan),
      ),
    ),
    "every-step-of-a-change-as-the-disk-looks": searchOf(
      suite,
      [Moment.MIDDLE, Moment.NOTED],
      ...parts(
        lasting.map((act) => planOf({}, at(0, act))),
        (orders, plan) => orders.looks(plan),
      ),
    ),
    "files-without-a-name-as-the-disk-looks": searchOf(
      suite,
      [Moment.NOTED],
      ...parts(
        [{}, IN_LINE].map((more) =>
          planOf(more, at(0, Act.WRITE_NAMELESS, Act.WRITE_NAMELESS), at(LATER_MS, Act.WRITE)),
        ),
        (orders, plan) => orders.looks(plan),
      ),
    ),
    "every-end-of-a-sync": searchOf(
      suite,
      [Moment.ASKED, Moment.NOTED],
      ...parts(
        [{}, IN_LINE].map((more) =>
          planOf(
            { ends: [0], ...more },
            at(0, Act.WRITE_NAMELESS, Act.SYNC),
            at(LATER_MS, Act.WRITE),
          ),
        ),
        (orders, plan) => orders.endsLater(plan),
      ),
    ),
    "every-step-of-a-page-that-is-left": searchOf(
      suite,
      [Moment.LEFT, Moment.REMOVED],
      ...parts(
        [planOf({ leavesAfterMs: LATER_MS }, at(0, Act.CHMOD), at(LATER_MS, Act.REMOVE))],
        (orders, plan) => orders.leaves(plan),
      ),
    ),
  } satisfies Record<string, Search>
}
