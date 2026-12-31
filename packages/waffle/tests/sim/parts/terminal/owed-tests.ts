/**
 * A reader that somebody has to wake, and meanwhile something else happens to one of the two: the page ends the reader, a signal lets
 * it go on, or whoever passes the lock on ends.
 */
import { expect, test } from "bun:test"
import { KernelRows } from "../../../kernel/core.ts"
import { P, Signal } from "../../../../kernel/tables/layout.ts"
import { type Case, type Pause, type ThreadRunner, type ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { For, MICROSECONDS, Seen } from "../../lock/watch.ts"
import { HANG_MS } from "../../seed-tests.ts"
import { Happened, type Note } from "../../threads.ts"
import { Called } from "../calls.ts"
import { rowOf } from "../tables.ts"
import { violationOf } from "./dropped-line-tests.ts"
import { SOON } from "./idle.ts"
import { actorFor, Mode, N, PAGE, programsOf, Saw, senderOf, type TerminalPlan } from "./plan.ts"
import { TerminalProperty } from "./properties.ts"
import { slotOf } from "./tables.ts"

const LETTERS = 3
/** Longer than a late wake may take. */
const HOLDS_MS = (5 * SOON) / MICROSECONDS
const SHUTS_MS = 300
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
const NOT_CONTINUED = {
  property: TerminalProperty.GOES_ON,
  cause: "a reader was let go on after a stop, and nobody woke it",
}
const NEXT_CHANGE = "reader-told-with-the-next-change"
const NEVER_WOKEN = "continued-child-never-woken"

/** The reader is the last program of the plan. */
abstract class Owed extends LockOrders<TerminalPlan> {
  protected readonly reader: number
  protected readonly sender: number
  constructor(
    runner: ThreadRunner<TerminalPlan>,
    suite: ThreadSuite<TerminalPlan>,
    own: TerminalPlan,
  ) {
    super(runner, suite, own, PAGE)
    this.reader = actorFor(programsOf(own) - 1)
    this.sender = actorFor(senderOf(own))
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

// A signal lets it go on

/** The reader is stopped before there is a line for it, and goes on afterwards. */
const CONTINUED: TerminalPlan = {
  ...ALONE,
  mode: Mode.SILENT,
  types: [{ afterMs: 20, letters: LETTERS }],
  sends: [
    { to: 0, afterMs: 10, signal: Signal.STOP },
    { to: 0, afterMs: 30, signal: Signal.CONT },
  ],
  shutsAfterMs: SHUTS_MS,
}
const lineAfter = (afterMs: number): TerminalPlan => ({
  ...CONTINUED,
  types: [{ afterMs, letters: LETTERS }],
})
class Continued extends Owed {
  /** With `isHeld` the sender stands still between the lock and the wake. */
  order(isHeld: boolean): Case<TerminalPlan> {
    if (!isHeld) return this.caseWith([])
    this.look([])
    const sends = this.found(
      "the signal",
      ({ kind, b }) => kind === (N.SENDS as number) && b === (Signal.CONT as number),
    )
    const unlocked = this.givesBack(this.sender, sends.step)!
    return this.caseWith([], { pauses: [this.holds(this.sender, unlocked.step)] })
  }
}
/** The line is there before the reader goes on, or comes while the sender stands still, or long after that. */
const CONTINUES = [
  [undefined, false, CONTINUED, undefined],
  [undefined, true, CONTINUED, undefined],
  [undefined, true, lineAfter(45), undefined],
  [undefined, true, lineAfter(100), undefined],
  [NEVER_WOKEN, false, CONTINUED, NOT_CONTINUED],
  [NEVER_WOKEN, true, CONTINUED, NOT_CONTINUED],
  [NEVER_WOKEN, false, lineAfter(100), NOT_CONTINUED],
] as const

// Whoever passes the lock on ends

/**
 * The reader sleeps for the lock. The writer that has it ends when it has given the lock back and before it wakes anybody. Until
 * the page buries it, the reader is stopped and let go on.
 */
class EndsWithTheLock extends Owed {
  order(): Case<TerminalPlan> {
    const writer = actorFor(0)
    this.look([])
    const writes = this.noted(writer, N.WRITES)!
    const has = this.takes(writer, writes.step)!
    const first: Pause = [writer, has.own + 1, HOLDS_MS]
    this.look([], { pauses: [first] })
    const deaths = [[writer, this.givesBack(writer, has.step)!.own + 1] as const]
    this.look([], { pauses: [first], deaths })
    const died = this.noted(writer, Happened.DIED)!
    const buries = this.holds(PAGE, died.step, 3 * HOLDS_MS)
    const one = this.caseWith([], { pauses: [first, buries], deaths })
    this.look([], one)
    const sleeps = this.found(
      "the wait for the lock",
      ({ actor, kind, a }) =>
        actor === this.reader && kind === (Seen.SLEEPS as number) && a === (For.LOCK as number),
    )
    const sends = this.found(
      "the signal",
      ({ kind, b }) => kind === (N.SENDS as number) && b === (Signal.CONT as number),
    )
    const buried = this.noted(PAGE, N.BURIED)!
    const goesOn = this.noted(this.reader, Seen.LOCK, sleeps.step)!
    if (sends.step < died.step || buried.step < sends.step || goesOn.step < sends.step)
      throw new Error("another order: the reader does not sleep on")
    return one
  }
}
const LOCKED: TerminalPlan = {
  ...ALONE,
  writers: [{ calls: [1], polls: false }],
  groups: [0, 0],
  types: [{ afterMs: 100, letters: LETTERS }],
  sends: [
    { to: 1, afterMs: 15, signal: Signal.STOP },
    { to: 1, afterMs: 2, signal: Signal.CONT },
  ],
  mortals: [0],
  shutsAfterMs: SHUTS_MS,
}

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
  for (const [mutant, isHeld, plan, expected] of CONTINUES)
    test(
      `${suite.name}: a stopped reader goes on with ${mutant ?? "no fault"}, a line comes after ${plan.types[0]!.afterMs} ms, and the sender is ${isHeld ? "" : "not "}held up`,
      async () => {
        const { violation } = await violationOf(suite, mutant, (runner) =>
          new Continued(runner, suite, plan).order(isHeld),
        )
        if (expected === undefined) return expect(violation).toBeUndefined()
        expect(violation).toMatchObject(expected)
      },
      HANG_MS,
    )
  test(
    `${suite.name}: a reader that goes on after a stop still waits for the lock when nobody was woken for that`,
    async () => {
      const { violation } = await violationOf(suite, undefined, (runner) =>
        new EndsWithTheLock(runner, suite, LOCKED).order(),
      )
      expect(violation).toBeUndefined()
    },
    HANG_MS,
  )
}
