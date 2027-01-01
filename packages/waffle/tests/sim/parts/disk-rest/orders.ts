/** A program ends or goes on in the middle of a change while the disk Worker looks, and then somebody else changes something for good. */
import { FileState } from "../../../../kernel/tables/store.ts"
import type { Access, Case, Pause, Switch, ThreadRunner, ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { type Search, searchOf } from "../../lock/scripted.ts"
import { Act, actorOf, diskOf, N, PAGE, type RestPlan, Saw, type Writer, writerOf } from "./plan.ts"
import { NOTE_DROPPED, RestMoment as Moment } from "./properties.ts"

const [FIRST, SECOND] = [actorOf(0), actorOf(1)] as const
/** By then the page has heard all that the disk Worker says of the first program. */
const LATER_MS = 40
/** By then the disk Worker rests, and without a hold-up it would have looked. */
const FIRST_MS = 10
/** The page hears only when what a lost program has left is put right. */
const LATE_MS = 5
/** The second program's removal takes less than half of one, and it begins at once. */
const STANDS_MS = 2
const MICROSECONDS = 1000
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
/** Nobody changes anything after the first program is gone, so nobody else wakes the disk Worker for what that one has changed. */
const lostAlone = (act: Act): RestPlan => planOf({ ends: [0] }, at(FIRST_MS, act))
/** The second program writes when the first one is gone. */
const lost = (act: Act, more: Partial<RestPlan> = {}): RestPlan =>
  planOf({ ends: [0], ...more }, at(FIRST_MS, act), at(LATER_MS, Act.WRITE))
/** Something is unsaved when the page is left, and the file with it loses its name then. */
const LEFT_WITH_A_REMOVAL = planOf(
  { leavesAfterMs: LATER_MS },
  at(FIRST_MS, Act.CHMOD),
  at(LATER_MS, Act.REMOVE),
)

/** In the file's states, what comes just before the look that the disk Worker rests after. */
const looksAt = ({ wantsAfterMs }: RestPlan): FileState =>
  wantsAfterMs === undefined ? FileState.CLOSED : FileState.RETURNING

class RestOrders extends LockOrders<RestPlan> {
  /** The accesses of `who` from the beginning of one of its acts until that is over. */
  private during(who: number, from = N.CHANGES, to = N.CHANGED, nth = 0): readonly Access[] {
    const [first, last] = [from, to].map(
      (kind) => this.notes.filter((note) => note.actor === who && note.kind === kind)[nth]!,
    )
    return this.accessesOf(who, first!.step).filter(({ step }) => step <= last!.step)
  }
  /** The disk Worker stands still just before it looks, and may go on when the first program has begun its act. */
  private get heldUp(): Pause {
    const { plan } = this
    const disk = diskOf(plan)
    const given = this.notes.find(
      ({ kind, a }) => kind === (Saw.FILE as number) && a === looksAt(plan),
    )!
    const begun = this.noted(FIRST, N.CHANGES)!
    const [next] = this.accessesOf(disk, given.step)
    return [disk, next!.own, (begun.at - given.at) / MICROSECONDS]
  }
  /** The disk Worker looks before each access of the first program, which makes that one and ends. */
  *ends(): Generator<Case<RestPlan>> {
    yield* this.each((own) => ({ deaths: [[FIRST, own + 1]] }))
  }
  /** It doesn't end, and only stands still there. */
  *looks(): Generator<Case<RestPlan>> {
    yield this.caseWith([])
    yield* this.each(() => ({}))
  }
  private *each(more: (own: number) => Partial<Case<RestPlan>>): Generator<Case<RestPlan>> {
    this.look([])
    const pauses = [this.heldUp]
    const disk = diskOf(this.plan)
    for (const { own } of this.during(FIRST))
      yield this.caseWith([[FIRST, own, disk]], { pauses, ...more(own) })
  }
  /** The first program ends before each access of its last act, and the disk Worker sleeps since the one before that, or since it looked. */
  *endsAtRest(): Generator<Case<RestPlan>> {
    this.look([])
    const last = this.plan.writers[writerOf(FIRST)]!.acts.length - 1
    const accesses = this.during(FIRST, N.CHANGES, N.CHANGED, last)
    const script: Switch[] = [[FIRST, accesses[0]!.own, diskOf(this.plan)]]
    for (const { own } of accesses) yield this.caseWith(script, { deaths: [[FIRST, own]] })
  }
  /**
   * The disk Worker looks in the middle of a change of the first program, which goes on and ends when the change is whole: before it gives
   * the lock back, and then right after that.
   */
  *endsWhole(): Generator<Case<RestPlan>> {
    this.look([])
    const pauses = [this.heldUp]
    const middle = this.takes(FIRST, this.noted(FIRST, N.CHANGES)!.step)!.own + 1
    const switches: Switch[] = [[FIRST, middle, diskOf(this.plan)]]
    this.look(switches, { pauses })
    const { own } = this.givesBack(FIRST, this.noted(FIRST, N.CHANGES)!.step)!
    for (const last of [own, own + 1])
      yield this.caseWith(switches, { pauses, deaths: [[FIRST, last]] })
  }
  /** The page that is left stands still before this access. That is long enough for all that the second program does. */
  private stands({ own }: Access): Partial<Case<RestPlan>> {
    return { pauses: [[PAGE, own, STANDS_MS]] }
  }
  /** The second program makes its change while a page that is left stands still before each of its accesses. */
  *leaves(): Generator<Case<RestPlan>> {
    this.look([])
    for (const access of this.during(PAGE, N.LEAVES, N.LEFT))
      yield this.caseWith([], this.stands(access))
  }
  /** The same before the first of them, and the second program ends before each access of its change. */
  *leavesToALostOne(): Generator<Case<RestPlan>> {
    this.look([])
    const stands = this.stands(this.during(PAGE, N.LEAVES, N.LEFT)[0]!)
    this.look([], stands)
    for (const { own } of this.during(SECOND))
      yield this.caseWith([], { ...stands, deaths: [[SECOND, own]] })
  }
}
type Make = (orders: RestOrders) => Iterable<Case<RestPlan>>
/** No order of these takes a change back. */
export const wholeChanges = (
  runner: ThreadRunner<RestPlan>,
  suite: ThreadSuite<RestPlan>,
): Iterable<Case<RestPlan>> => new RestOrders(runner, suite, lost(Act.WRITE), FIRST).endsWhole()
const LEFT_WITH_A_LOST_REMOVAL: RestPlan = { ...LEFT_WITH_A_REMOVAL, ends: [1] }
/** A program ends before each access of a removal while a page is left. The first of them come before the name goes. */
export const lostRemovals = (
  runner: ThreadRunner<RestPlan>,
  suite: ThreadSuite<RestPlan>,
): Iterable<Case<RestPlan>> =>
  new RestOrders(runner, suite, LEFT_WITH_A_LOST_REMOVAL, FIRST).leavesToALostOne()

export function restSearchesOf(suite: ThreadSuite<RestPlan>) {
  const parts = (plans: readonly RestPlan[], make: Make) =>
    plans.map(
      (plan) => (runner: ThreadRunner<RestPlan>) =>
        make(new RestOrders(runner, suite, plan, FIRST)),
    )
  return {
    "every-end-of-a-change-as-the-disk-looks": searchOf(
      suite,
      [Moment.MIDDLE, Moment.TAKEN_BACK, Moment.NOTED],
      ...parts(
        lasting.map((act) => lost(act)).concat(lost(Act.WRITE, { hearsAfterMs: LATE_MS })),
        (orders) => orders.ends(),
      ),
    ),
    "every-end-of-a-change-as-the-disk-looks-in-line": searchOf(
      suite,
      [Moment.MIDDLE, Moment.TAKEN_BACK, Moment.NOTED],
      ...parts(
        lasting.map((act) => lost(act, IN_LINE)),
        (orders) => orders.ends(),
      ),
    ),
    "every-end-of-a-change-as-the-disk-rests": searchOf(
      suite,
      [Moment.NOTED],
      ...parts(lasting.map((act) => lost(act)).concat(lasting.map(lostAlone)), (orders) =>
        orders.endsAtRest(),
      ),
    ),
    "every-step-of-a-change-as-the-disk-looks": searchOf(
      suite,
      [Moment.MIDDLE, Moment.NOTED],
      ...parts(
        lasting.map((act) => planOf({}, at(FIRST_MS, act))),
        (orders) => orders.looks(),
      ),
    ),
    "files-without-a-name-as-the-disk-looks": searchOf(
      suite,
      [Moment.NOTED],
      ...parts(
        [{}, IN_LINE].map((more) =>
          planOf(
            more,
            at(FIRST_MS, Act.WRITE_NAMELESS, Act.WRITE_NAMELESS),
            at(LATER_MS, Act.WRITE),
          ),
        ),
        (orders) => orders.looks(),
      ),
    ),
    "every-end-of-a-sync": searchOf(
      suite,
      [Moment.ASKED, Moment.NOTED],
      ...parts(
        [{}, IN_LINE].map((more) =>
          planOf(
            { ends: [0], ...more },
            at(FIRST_MS, Act.WRITE_NAMELESS, Act.SYNC),
            at(LATER_MS, Act.WRITE),
          ),
        ),
        (orders) => orders.endsAtRest(),
      ),
    ),
    "every-step-of-a-page-that-is-left": searchOf(
      suite,
      // The last one is a fault of the kernel. When it is repaired, the rule has to refuse what it lets pass now.
      [Moment.LEFT, Moment.REMOVED, NOTE_DROPPED],
      ...parts([LEFT_WITH_A_REMOVAL], (orders) => orders.leaves()),
    ),
    "every-end-of-a-program-as-a-page-is-left": searchOf(
      suite,
      [Moment.LEFT, Moment.REMOVED],
      ...parts([LEFT_WITH_A_LOST_REMOVAL], (orders) => orders.leavesToALostOne()),
    ),
  } satisfies Record<string, Search>
}
