/**
 * A reader that somebody has to wake, and meanwhile something else happens to one of the two: the page ends the reader.
 */
import { expect, test } from "bun:test"
import { KernelRows } from "../../../kernel/core.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { type Case, type Pause, type ThreadRunner, type ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { MICROSECONDS, Seen } from "../../lock/watch.ts"
import { HANG_MS } from "../../seed-tests.ts"
import { Happened, type Note } from "../../threads.ts"
import { Called } from "../calls.ts"
import { rowOf } from "../tables.ts"
import { violationOf } from "./dropped-line-tests.ts"
import { SOON } from "./idle.ts"
import { actorFor, Mode, N, PAGE, Saw, type TerminalPlan } from "./plan.ts"
import { TerminalProperty } from "./properties.ts"
import { slotOf } from "./tables.ts"

const LETTERS = 3
/** Longer than a late wake may take. */
const HOLDS_MS = (5 * SOON) / MICROSECONDS
const ALONE: TerminalPlan = {
  isChecked: false,
  writers: [],
  reads: true,
  groups: [0],
  mode: Mode.LINES,
  holdsBack: false,
  asks: [],
  types: [],
  sends: [],
  ends: [],
  mortals: [],
  sizes: [],
}
const TOO_LATE = {
  property: TerminalProperty.GOES_ON,
  cause: "there were keys for a reader that waited, and nobody told it",
}
const NEXT_CHANGE = "reader-told-with-the-next-change"

/** The reader is the last program of the plan. */
abstract class Owed extends LockOrders<TerminalPlan> {
  constructor(
    runner: ThreadRunner<TerminalPlan>,
    suite: ThreadSuite<TerminalPlan>,
    own: TerminalPlan,
  ) {
    super(runner, suite, own, PAGE)
  }
  /** `who` stands still before its first access after this step. */
  protected holds(who: number, after: number, ms = HOLDS_MS): Pause {
    return [who, this.accessesOf(who, after)[0]!.own, ms]
  }
  protected found(what: string, isIt: (note: Note) => boolean): Note {
    const note = this.notes.find(isIt)
    if (note === undefined) throw new Error(`another order: ${what} has not come`)
    return note
  }
}

// The page ends the reader

/** Where the writer stands still when the page ends the reader. */
enum Held {
  BEFORE = "before it wakes anybody",
  BETWEEN = "between the word of the process and that of its Worker",
  BEHIND = "when it has woken the page, which comes after all programs",
}
/** By then the reader sleeps. */
const PRINTS_MS = 20
const ENDED: TerminalPlan = {
  ...ALONE,
  writers: [{ calls: [1], polls: false }],
  groups: [0, 0],
  types: [{ afterMs: PRINTS_MS + HOLDS_MS / 2, letters: LETTERS }],
  ends: [{ program: 1, afterMs: PRINTS_MS + 2 * HOLDS_MS, marked: true }],
}
/** The writer has the lock when a line comes. So it looks at the line, takes the reader off its list, and has to wake it. */
class EndedMeanwhile extends Owed {
  private readonly writer = actorFor(0)
  order(held: Held): Case<TerminalPlan> {
    this.look([])
    const { own } = this.takes(this.writer, this.noted(this.writer, N.WRITES)!.step)!
    const first: readonly Pause[] = [
      [this.writer, own, PRINTS_MS],
      [this.writer, own + 1, HOLDS_MS],
    ]
    this.look([], { pauses: first })
    const pauses = first.concat([this.holds(this.writer, this.stepOf(held), 3 * HOLDS_MS)])
    const one = this.caseWith([], { pauses })
    this.look([], one)
    const ends = this.found("the end", ({ kind }) => kind === (Seen.MARK as number))
    const goesOn = this.notes.findLast(
      ({ actor, kind }) => actor === this.writer && kind === Happened.RESUMED,
    )!
    if (goesOn.step < ends.step)
      throw new Error("another order: the writer goes on before the reader ends")
    return one
  }
  private stepOf(held: Held): number {
    const { writer } = this
    const { step } = this.noted(writer, Saw.WAITING)!
    if (held === Held.BEFORE) return this.givesBack(writer, step)!.step
    const word = held === Held.BETWEEN ? rowOf(slotOf(1)) + P.Wake : KernelRows.G.ScreenWake
    return this.found(
      held,
      ({ actor, kind, a, step: at }) =>
        actor === writer && kind === (Called.CHANGED as number) && a === word && at > step,
    ).step
  }
}
/** With the fault nobody changes a word of the reader. */
const ENDS = [
  [undefined, Held.BEFORE, undefined],
  [undefined, Held.BETWEEN, undefined],
  [undefined, Held.BEHIND, undefined],
  [NEXT_CHANGE, Held.BEFORE, TOO_LATE],
  [NEXT_CHANGE, Held.BEHIND, TOO_LATE],
] as const

export function testOwedWakes(suite: ThreadSuite<TerminalPlan>): void {
  for (const [mutant, held, expected] of ENDS)
    test(
      `${suite.name}: the page ends a reader with ${mutant ?? "no fault"}, and whoever has to wake it is held up ${held}`,
      async () => {
        const { violation } = await violationOf(suite, mutant, (runner) =>
          new EndedMeanwhile(runner, suite, ENDED).order(held),
        )
        if (expected === undefined) return expect(violation).toBeUndefined()
        expect(violation).toMatchObject(expected)
      },
      HANG_MS,
    )
}
