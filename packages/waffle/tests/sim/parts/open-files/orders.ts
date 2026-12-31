/** The program ends before each of its accesses, or puts its change back and ends before each access of that. */
import type { Case, ThreadRunner, ThreadSuite } from "../../engine.ts"
import { LockOrders, type Script } from "../../lock/lock-orders.ts"
import { Scripted, searchOf } from "../../lock/scripted.ts"
import { everyEndOf } from "../every-end.ts"
import { everyTurnOf } from "../every-turn.ts"
import {
  Does,
  KEPT,
  LATE,
  N,
  NEW,
  type OpenFilesPlan,
  OTHER,
  PAGE,
  type Step,
  VICTIM,
} from "./plan.ts"
import { OpenFilesMoment as Moment } from "./rules.ts"

const open = (path: string): Step => ({ does: Does.OPEN, path })
const unlink = (path: string): Step => ({ does: Does.UNLINK, path })
const rename = (path: string, to: string): Step => ({ does: Does.RENAME, path, to })
const [WRITE, CUT, EMPTY, CLOSE, TELL] = [
  Does.WRITE,
  Does.CUT,
  Does.EMPTY,
  Does.CLOSE,
  Does.TELL,
].map((does): Step => ({ does })) as [Step, Step, Step, Step, Step]
const planOf = (...steps: Step[]): OpenFilesPlan => ({
  isChecked: false,
  steps,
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
] as const
const closing = changes.map((plan) => ({ ...plan, closes: true }))
const bringing = [planOf(unlink(LATE)), planOf(open(NEW), rename(NEW, LATE))].map((plan) => ({
  ...plan,
  keeps: 1 as const,
}))

/** Once the page has heard that the file has no name, the program changes others, and frees what somebody has left. */
const keepingTwice: OpenFilesPlan = {
  ...planOf(unlink(LATE), TELL, open(NEW), WRITE, unlink(NEW), CLOSE),
  keeps: 2,
}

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
/**
 * The page closes the file and keeps it again. The program goes on before one of its accesses there, and stands still wherever it has
 * the lock.
 */
class KeepsTwice extends LockOrders<OpenFilesPlan> {
  *all(): Generator<Case<OpenFilesPlan>> {
    this.look([])
    const told = this.told()
    const heard: Script = [[VICTIM, told, PAGE]]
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
  /** The first access of the program after it has told the page. */
  private told(): number {
    const tells = this.plan.steps.findIndex(({ does }) => does === Does.TELL)
    const done = this.notes.find(({ kind, a }) => kind === (N.DONE as number) && a === tells)!
    return this.accessesOf(VICTIM, done.step)[0]!.own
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
  "every-end-at-a-file-that-is-kept": everyEndOf(suite, {
    plans: [bringing[0]!, ...bringing.slice(1)],
    mortal: VICTIM,
    first: VICTIM,
    reaches: [Moment.KEEPS],
  }),
  "every-turn-at-a-file-that-is-kept-again": searchOf(suite, [Moment.KEEPS_NAMELESS], (runner) =>
    new KeepsTwice(runner, suite, keepingTwice, PAGE).all(),
  ),
  "every-turn-at-a-file-that-is-kept": everyTurnOf(suite, {
    plans: [bringing[0]!, ...bringing.slice(1)],
    first: VICTIM,
    other: PAGE,
    reaches: [Moment.KEEPS],
  }),
})
