/** The program ends before each of its accesses, or puts its change back and ends before each access of that. */
import type { Access, Case, ThreadRunner, ThreadSuite } from "../../engine.ts"
import { LockOrders, type Script } from "../../lock/lock-orders.ts"
import { Scripted, searchInParts, searchOf } from "../../lock/scripted.ts"
import { Seen } from "../../lock/watch.ts"
import { LOCK_OWNER } from "../../../../kernel/tables/store.ts"
import { everyEndOf } from "../every-end.ts"
import { everyTurnOf } from "../every-turn.ts"
import {
  ALSO,
  Does,
  FOLDER,
  KEPT,
  type Kill,
  LATE,
  N,
  NEW,
  type OpenFilesPlan,
  OTHER,
  pageOf,
  type Step,
  VICTIM,
} from "./plan.ts"
import { OpenFilesMoment as Moment } from "./rules.ts"

const open = (path: string): Step => ({ does: Does.OPEN, path })
const unlink = (path: string): Step => ({ does: Does.UNLINK, path })
const rename = (path: string, to: string): Step => ({ does: Does.RENAME, path, to })
const link = (path: string, to: string): Step => ({ does: Does.LINK, path, to })
const folder = (does: Does.MKDIR | Does.RMDIR): Step => ({ does, path: FOLDER })
const [EXTEND, CHMOD, TIMES] = [Does.EXTEND, Does.CHMOD, Does.TIMES].map((does): Step => ({
  does,
})) as [Step, Step, Step]
const [WRITE, CUT, EMPTY, CLOSE, TELL] = [
  Does.WRITE,
  Does.CUT,
  Does.EMPTY,
  Does.CLOSE,
  Does.TELL,
].map((does): Step => ({ does })) as [Step, Step, Step, Step, Step]
const planOf = (...steps: Step[]): OpenFilesPlan => ({
  isChecked: false,
  programs: [steps],
  keeps: 0,
  ends: true,
  closes: false,
})
/** Each ends with the end of the process, which closes what is still open. */
const changes = [
  planOf(open(NEW), WRITE),
  planOf(open(KEPT), WRITE, CUT, EMPTY, CLOSE),
  planOf(open(NEW), unlink(NEW), CLOSE),
  planOf(open(KEPT), unlink(KEPT)),
  planOf(open(NEW), WRITE, rename(NEW, KEPT)),
  planOf(rename(OTHER, KEPT)),
  planOf(open(KEPT), EXTEND, CHMOD, TIMES, link(KEPT, ALSO), unlink(KEPT)),
  planOf(folder(Does.MKDIR), rename(OTHER, `${FOLDER}/moved`), unlink(KEPT)),
  planOf(open(NEW), link(NEW, ALSO), rename(ALSO, OTHER), TIMES, CLOSE),
  planOf(folder(Does.MKDIR), folder(Does.RMDIR), link(OTHER, NEW), rename(NEW, KEPT)),
] as const
const closing = changes.map((plan) => ({ ...plan, closes: true }))
const bringing = [planOf(unlink(LATE)), planOf(open(NEW), rename(NEW, LATE))].map((plan) => ({
  ...plan,
  keeps: 1 as const,
}))

/** Once the page has heard that the file has no name, the program changes others, and frees what somebody has left. */
const keepingTwice: OpenFilesPlan = {
  ...planOf(unlink(LATE), TELL, open(NEW), WRITE, unlink(NEW), CLOSE),
  ends: false,
  keeps: 2,
}

const PAGE = pageOf(keepingTwice)

/** More accesses than it takes to put a change back and give the lock back. */
const TIDIES = 1000
class Tidying extends Scripted<OpenFilesPlan> {
  private stepsAfter(own: number, more: Partial<Case<OpenFilesPlan>>): number {
    this.run(this.caseWith([], more))
    const last = Array.from(this.accesses()).findLast(({ actor }) => actor === VICTIM)
    return last === undefined ? 0 : last.own - own
  }
  /** `every` leaves accesses out between two at which the change is cut off, because each of them makes so many orders. */
  *endsOf(plan: OpenFilesPlan, every: number): Generator<Case<OpenFilesPlan>> {
    const all = this.stepsAfter(0, { plan })
    for (let own = 1; own <= all; own += every) {
      const tidies = this.stepsAfter(own, { plan, deaths: [[VICTIM, own, TIDIES]] })
      for (let more = 0; more <= tidies; more++)
        yield this.caseWith([], { plan, deaths: [[VICTIM, own, more]] })
    }
  }
}
abstract class Hears extends LockOrders<OpenFilesPlan> {
  /** The page goes on as soon as the first program has told it that the file has no name. */
  protected told(plan = this.plan): Script {
    this.look([], { plan })
    const tells = plan.programs[VICTIM]!.findIndex(({ does }) => does === Does.TELL)
    const done = this.notes.find(({ kind, a }) => kind === (N.DONE as number) && a === tells)!
    return [[VICTIM, this.accessesOf(VICTIM, done.step)[0]!.own, pageOf(plan)]]
  }
}
/**
 * The page closes the file and keeps it again. The program goes on before one of its accesses there, and stands still wherever it has
 * the lock.
 */
class KeepsTwice extends Hears {
  *all(): Generator<Case<OpenFilesPlan>> {
    const heard = this.told()
    const [[, told]] = heard as [Script[number]]
    this.look(heard)
    const closes = this.noted(PAGE, N.CLOSES)!.step
    const page = this.accessesOf(PAGE, closes)
    for (const { own } of page) yield* this.between(heard.concat([[PAGE, own, VICTIM]]), told)
  }
  /** The page finds the lock taken there, and comes again as soon as the program has given it back. */
  private *between(script: Script, told: number): Generator<Case<OpenFilesPlan>> {
    this.look(script)
    const steps = this.allTakes(VICTIM).filter(({ own }) => own > told)
    for (const { own, step } of steps) {
      const taken = script.concat([[VICTIM, own + 1, PAGE]])
      this.look(taken)
      const gives = this.givesBack(VICTIM, step)
      yield this.caseWith(taken)
      if (gives) yield this.caseWith(taken.concat([[VICTIM, gives.own + 1, PAGE]]))
    }
  }
}
const SECOND = 1
/** Two programs change the same files, and both end. The page may be keeping one of these files meanwhile. */
const both: readonly OpenFilesPlan[] = [
  [
    [open(NEW), WRITE, rename(NEW, KEPT)],
    [open(KEPT), WRITE, CUT, CLOSE],
  ],
  [[open(KEPT), unlink(KEPT)], [rename(OTHER, KEPT)]],
  [
    [open(NEW), unlink(NEW), CLOSE],
    [open(NEW), WRITE, EMPTY],
  ],
  [
    [open(KEPT), EXTEND, link(KEPT, ALSO), CLOSE],
    [link(OTHER, NEW), rename(NEW, KEPT), unlink(ALSO)],
  ],
  [
    [folder(Does.MKDIR), rename(OTHER, `${FOLDER}/moved`)],
    [rename(KEPT, OTHER), unlink(OTHER)],
  ],
  [[unlink(LATE)], [open(NEW), rename(NEW, LATE)]],
  [[link(LATE, NEW), unlink(LATE)], [unlink(NEW)]],
].map((programs) => ({
  ...planOf(),
  programs,
  keeps: programs.flat().some(({ path, to }) => path === LATE || to === LATE) ? 1 : 0,
}))
/** Neither is a multiple of what a loop of the core takes, or of the other, so they come to each pair of places in one. */
const [STEP_OF_FIRST, STEP_OF_SECOND] = [5, 11] as const
/**
 * The first program ends, which can leave the lock and a change to the page, and then the second one, which may have waited for that
 * lock or stands somewhere between two of its changes.
 */
class BothEnd extends LockOrders<OpenFilesPlan> {
  *all(plan: OpenFilesPlan): Generator<Case<OpenFilesPlan>> {
    for (const script of this.begins(plan)) yield* this.endsAfter(plan, script)
  }
  /** The second program has not begun, or has just given the lock back for the first, the second or a later time. */
  private begins(plan: OpenFilesPlan): readonly Script[] {
    this.look([[VICTIM, 1, SECOND]], { plan })
    const gives: Access[] = []
    let next = this.givesBack(SECOND)
    while (next) {
      gives.push(next)
      next = this.givesBack(SECOND, next.step)
    }
    const later = gives.map(({ own }): Script => [
      [VICTIM, 1, SECOND],
      [SECOND, own + 1, VICTIM],
    ])
    return [[] as Script].concat(later)
  }
  private *endsAfter(plan: OpenFilesPlan, script: Script): Generator<Case<OpenFilesPlan>> {
    this.look(script, { plan })
    const all = this.accessesOf(VICTIM).length
    for (let own = 1; own <= all; own += STEP_OF_FIRST) {
      const first = [VICTIM, own] as const
      this.look(script, { plan, deaths: [first] })
      const isFrom = own % STEP_OF_SECOND
      const places = this.accessesOf(SECOND).filter((one) => one.own % STEP_OF_SECOND === isFrom)
      for (const { own: second } of places)
        yield this.caseWith(script, { plan, deaths: [first, [SECOND, second]] })
    }
  }
}
const REST: Step = { does: Does.REST }
/** So many turns that nobody takes by themselves, once the page has heard of the name. */
const MOST_TURNS = 3
/** The page and two programs. One takes the name away, and the other one frees what somebody has left. */
const three: readonly OpenFilesPlan[] = [
  {
    ...keepingTwice,
    programs: [
      [unlink(LATE), TELL, REST],
      [open(NEW), { does: Does.REAP }],
    ],
  },
  {
    ...keepingTwice,
    programs: [
      [unlink(LATE), TELL, REST],
      [open(NEW), unlink(NEW), CLOSE],
    ],
  },
  { ...keepingTwice, programs: [[open(NEW), rename(NEW, LATE), TELL, REST], [unlink(OTHER)]] },
  { ...keepingTwice, keeps: 1, programs: [[unlink(LATE)], [unlink(KEPT)]] },
]
/**
 * Everybody goes on in the middle of the others' calls: wherever somebody has just taken the kernel's lock or given it back, each of
 * the others in turn. Between two of these places it makes no difference to the tables who goes first.
 */
class TurnsAtLock extends Hears {
  *all(plan: OpenFilesPlan): Generator<Case<OpenFilesPlan>> {
    yield* this.after(plan, plan.keeps > 1 ? this.told(plan) : [], MOST_TURNS)
  }
  private *after(
    plan: OpenFilesPlan,
    script: Script,
    left: number,
  ): Generator<Case<OpenFilesPlan>> {
    yield this.caseWith(script, { plan })
    if (left === 0) return
    for (const next of this.nextTurns(plan, script)) yield* this.after(plan, next, left - 1)
  }
  private nextTurns(plan: OpenFilesPlan, script: Script): readonly Script[] {
    this.look(script, { plan })
    const page = pageOf(plan)
    const actors = Array.from({ length: page + 1 }, (_, actor) => actor)
    const last = script.at(-1)
    const all = Array.from(this.accesses())
    // Its actor stands still before that access, so the turn begins right after the one before it.
    const from = last ? this.stepOf(all, last[0], last[1] - 1) : 0
    // The page only looks from then on.
    const until = this.notes.findLast(({ kind }) => kind === (N.GONE as number))?.step ?? Infinity
    const places = this.afterLockChanges(all).filter(({ step }) => step > from && step <= until)
    return places.flatMap(({ actor, own }) =>
      actors
        .filter((other) => other !== actor)
        .map((other): Script => script.concat([[actor, own, other]])),
    )
  }
  private stepOf(all: readonly Access[], who: number, which: number): number {
    return all.find(({ actor, own }) => actor === who && own === which)?.step ?? 0
  }
  /** What each actor does next once it has taken the lock or given it back. */
  private afterLockChanges(all: readonly Access[]): readonly Access[] {
    const changes = new Set(this.lockChanges())
    const before = new Map<number, number>()
    return all.filter(({ actor, step }) => {
      const last = before.get(actor)
      before.set(actor, step)
      return last !== undefined && changes.has(last)
    })
  }
  private lockChanges(): readonly number[] {
    return this.notes
      .filter(({ kind, a, b }) => kind === (Seen.LOCK as number) && ((a ^ b) & LOCK_OWNER) !== 0)
      .map(({ step }) => step)
  }
}

/** Enough to put a change back and to give the lock back. */
const GOES_ON = 200
const kills: readonly Kill[] = [
  { marks: false, goesOn: GOES_ON },
  { marks: false },
  { marks: true, goesOn: GOES_ON },
  { marks: true },
]
/**
 * The page ends the Worker while that is before one of its accesses. It goes on from there, and the browser stops it a little later. The
 * seed says how much later. With the same one everywhere it could always be after the end of the program.
 */
class Killed extends LockOrders<OpenFilesPlan> {
  *all(plan: OpenFilesPlan): Generator<Case<OpenFilesPlan>> {
    this.look([], { plan: { ...plan, kill: undefined } })
    for (const { own } of this.accessesOf(VICTIM)) {
      const script: Script = [[VICTIM, own, pageOf(plan)]]
      const more = { plan, seed: own }
      yield this.caseWith(script, more)
      const later = plan.kill?.marks ? this.onceFree(script, more) : undefined
      if (later) yield this.caseWith(later, more)
    }
  }
  /** The page needs the lock to tell a Worker to stop. When it finds it taken, it goes on as soon as the program has given it back. */
  private onceFree(script: Script, more: Partial<Case<OpenFilesPlan>>): Script | undefined {
    this.look(script, more)
    const page = pageOf(more.plan!)
    const waits = this.notes.find(
      ({ actor, kind, b }) =>
        actor === page && kind === (Seen.LOCK as number) && (b & LOCK_OWNER) === VICTIM + 1,
    )
    const gives = waits && this.givesBack(VICTIM, waits.step)
    return gives && script.concat([[VICTIM, gives.own + 1, page]])
  }
}

/** No multiple of what a loop of the core takes, so it comes to each place in one. */
const SOME = 7

export const openFileSearchesOf = (suite: ThreadSuite<OpenFilesPlan>) => ({
  "every-end-of-a-change-of-an-open-file": everyEndOf(suite, {
    plans: [changes[0], ...changes.slice(1), ...closing],
    mortal: VICTIM,
    first: VICTIM,
    reaches: [Moment.UNDONE, Moment.FINISHED, Moment.SEEN],
  }),
  "every-end-of-an-undo-at-an-open-file": searchOf(
    suite,
    [Moment.UNDONE, Moment.TIDIED],
    ...changes.map(
      (plan) => (runner: ThreadRunner<OpenFilesPlan>) =>
        new Tidying(runner, suite, plan, VICTIM).endsOf(plan, SOME),
    ),
  ),
  "every-kill-at-an-open-file": searchInParts(
    suite,
    kills.flatMap((kill) =>
      changes.map((plan) => ({
        reaches: kill.marks ? [Moment.STOPPED, Moment.SEEN] : [Moment.UNDONE, Moment.SEEN],
        casesOf: (runner) => new Killed(runner, suite, plan, VICTIM).all({ ...plan, kill }),
      })),
    ),
  ),
  "both-end-at-the-same-files": searchOf(
    suite,
    [Moment.UNDONE, Moment.FINISHED, Moment.SEEN],
    ...both.map(
      (plan) => (runner: ThreadRunner<OpenFilesPlan>) =>
        new BothEnd(runner, suite, plan, VICTIM).all(plan),
    ),
  ),
  "every-end-at-a-file-that-is-kept": everyEndOf(suite, {
    plans: [bringing[0]!, ...bringing.slice(1)],
    mortal: VICTIM,
    first: VICTIM,
    reaches: [Moment.KEEPS],
  }),
  "every-turn-at-a-file-that-is-kept-again": searchOf(suite, [Moment.LEFT], (runner) =>
    new KeepsTwice(runner, suite, keepingTwice, PAGE).all(),
  ),
  "three-at-a-file-that-is-kept": searchInParts(
    suite,
    three.map((plan) => ({
      reaches: plan.keeps > 1 ? [Moment.KEEPS, Moment.LEFT] : [Moment.KEEPS],
      // The page goes first. Otherwise the name is gone before it has kept the file.
      casesOf: (runner) => new TurnsAtLock(runner, suite, plan, pageOf(plan)).all(plan),
    })),
  ),
  "every-turn-at-a-file-that-is-kept": everyTurnOf(suite, {
    plans: [bringing[0]!, ...bringing.slice(1)],
    first: VICTIM,
    other: PAGE,
    reaches: [Moment.KEEPS],
  }),
})
