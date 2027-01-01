/**
 * A reader that somebody has to wake, and meanwhile something else happens to one of the two: the page ends the reader, a signal lets
 * it go on, or whoever passes the lock on ends.
 */
import { expect, test } from "bun:test"
import { KernelRows } from "../../../kernel/core.ts"
import { P, Signal } from "../../../../kernel/tables/layout.ts"
import { type Case, type Pause, type ThreadRunner, type ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { For, Seen } from "../../lock/watch.ts"
import { HANG_MS } from "../../seed-tests.ts"
import { Happened, type Note } from "../../threads.ts"
import { Called } from "../calls.ts"
import { rowOf } from "../tables.ts"
import {
  ALONE,
  HOLDS_MS,
  LETTERS,
  NEXT_CHANGE,
  SHUTS_MS,
  TOO_LATE,
  violationOf,
} from "./dropped-line-tests.ts"
import { actorFor, Mode, N, PAGE, programsOf, Saw, senderOf, type TerminalPlan } from "./plan.ts"
import { TerminalProperty } from "./properties.ts"
import { slotOf } from "./tables.ts"

const NOT_CONTINUED = {
  property: TerminalProperty.GOES_ON,
  cause: "a reader was let go on after a stop, and nobody woke it",
}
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
  BEHIND = "when it has changed the word of the page, which comes after all programs",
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
/** When the line comes. */
enum Line {
  BEFORE = "before the reader goes on",
  MEANWHILE = "while the sender stands still",
  AFTER = "long after the reader goes on",
}
const LINES: Readonly<Record<Line, TerminalPlan>> = {
  [Line.BEFORE]: CONTINUED,
  [Line.MEANWHILE]: lineAfter(45),
  [Line.AFTER]: lineAfter(100),
}
class Continued extends Owed {
  /** With `isHeld` the sender stands still between the lock and the wake. */
  order(isHeld: boolean): Case<TerminalPlan> {
    this.look([])
    if (!isHeld) return this.caseWith([])
    const unlocked = this.givesBack(this.sender, this.continues().step)!
    const one = this.caseWith([], { pauses: [this.holds(this.sender, unlocked.step)] })
    this.look([], one)
    return one
  }
  /** Says so when the line has come at another time in the last run. */
  check(line: Line): void {
    const goesOn = this.continues()
    const { step } = this.found("the line", ({ kind }) => kind === (Saw.TYPED as number))
    const isBefore = step < goesOn.step
    const isAfter = step > (this.noted(this.sender, Happened.RESUMED) ?? goesOn).step
    if (isBefore !== (line === Line.BEFORE) || isAfter !== (line === Line.AFTER))
      throw new Error(`another order: the line does not come ${line}`)
  }
  /** Says so when the sender goes on before the page ends the reader. */
  checkEnd(): void {
    const ends = this.found("the end", ({ kind }) => kind === (Seen.MARK as number))
    const holds = this.noted(this.sender, Happened.HELD)!
    const goesOn = this.noted(this.sender, Happened.RESUMED)!
    if (ends.step < holds.step || goesOn.step < ends.step)
      throw new Error("another order: the reader does not end while the sender stands still")
  }
  private continues(): Note {
    return this.found(
      "the signal",
      ({ kind, b }) => kind === (N.SENDS as number) && b === (Signal.CONT as number),
    )
  }
}
const CONTINUES = [
  [undefined, false, Line.BEFORE, undefined],
  [undefined, true, Line.BEFORE, undefined],
  [undefined, true, Line.MEANWHILE, undefined],
  [undefined, true, Line.AFTER, undefined],
  [NEVER_WOKEN, false, Line.BEFORE, NOT_CONTINUED],
  [NEVER_WOKEN, true, Line.BEFORE, NOT_CONTINUED],
  [NEVER_WOKEN, false, Line.AFTER, NOT_CONTINUED],
] as const
/** The page ends the reader while the sender still has to wake it. */
const LET_GO_AND_ENDED: TerminalPlan = {
  ...LINES[Line.AFTER],
  ends: [{ program: 0, afterMs: 45, marked: true }],
}
/** What the sender does after that. Without another call it says nothing more until the page ends its Worker as well. */
const AFTERWARDS = {
  "sends nothing more": LET_GO_AND_ENDED,
  "sends one more signal": {
    ...LET_GO_AND_ENDED,
    sends: CONTINUED.sends.concat({ to: 0, afterMs: 30, signal: Signal.CONT }),
  },
} as const satisfies Record<string, TerminalPlan>

// Whoever passes the lock on ends

/**
 * The reader sleeps for the lock. The writer that has it ends when it has given the lock back and before it wakes anybody. Until
 * the page buries it, the reader is stopped and let go on.
 *
 * This says only that such a reader is not taken for one that is late. The run has no `Happened.MISSED`, because the scheduler makes none
 * while anybody is held up. What that note must not change is in `terminal-waits.sim.ts` alone, with notes written by hand.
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
  for (const [mutant, isHeld, line, expected] of CONTINUES)
    test(
      `${suite.name}: a stopped reader goes on with ${mutant ?? "no fault"}, a line comes ${line}, and the sender is ${isHeld ? "" : "not "}held up`,
      async () => {
        const { violation } = await violationOf(suite, mutant, (runner) => {
          const orders = new Continued(runner, suite, LINES[line])
          const one = orders.order(isHeld)
          orders.check(line)
          return one
        })
        if (expected === undefined) return expect(violation).toBeUndefined()
        expect(violation).toMatchObject(expected)
      },
      HANG_MS,
    )
  for (const [afterwards, plan] of Object.entries(AFTERWARDS))
    test(
      `${suite.name}: the page ends a reader that was let go on, before the sender has woken it, and that one ${afterwards}`,
      async () => {
        const make = (runner: ThreadRunner<TerminalPlan>) => {
          const orders = new Continued(runner, suite, plan)
          const one = orders.order(true)
          orders.checkEnd()
          return one
        }
        expect((await violationOf(suite, undefined, make)).violation).toBeUndefined()
        expect((await violationOf(suite, NEVER_WOKEN, make)).violation).toMatchObject(NOT_CONTINUED)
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
