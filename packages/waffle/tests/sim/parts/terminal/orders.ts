/** Somebody at the terminal ends before each of its accesses or stands still with the lock, while others print or the page types. */
import { Flush, Signal } from "../../../kernel/core.ts"
import type { Access, Case, Pause, ThreadRunner, ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { type Search, searchOf } from "../../lock/scripted.ts"
import type { Note } from "../../threads.ts"
import { Called } from "../calls.ts"
import { everyEndOf } from "../every-end.ts"
import {
  actorFor,
  Asks,
  FIRST_PROGRAM,
  Key,
  Mode,
  N,
  PAGE,
  Saw,
  senderOf,
  shellOf,
  type TerminalPlan,
  type Writer,
} from "./plan.ts"
import { HUNG_UP, MUTED, SEEN_FIRST, SHOWN_LATE, TerminalMoment, TOLD_LATER } from "./properties.ts"

const WRITER = FIRST_PROGRAM
const writer = (letters: number): Writer => ({ calls: [letters], piece: 1 << 20, polls: false })
/** More than there is room for. */
const LONG = 40_000
const ONE: TerminalPlan = {
  isChecked: false,
  writers: [writer(1)],
  reads: false,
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
const FULL: TerminalPlan = { ...ONE, writers: [writer(2 * LONG)] }
const TWO: TerminalPlan = { ...ONE, writers: [writer(LONG), writer(1)], groups: [0, 0] }

/** The page types when the writer has long ended. */
const LATE: TerminalPlan = { ...ONE, types: [{ afterMs: 20, letters: 3 }] }
/** The page only asks for a size. After a key it would look again as soon as it has shown something. */
const SIZED: TerminalPlan = { ...ONE, sizes: [0] }
/** The page types and asks for a size at once, or also for another one later. */
const ASKED: TerminalPlan = { ...SIZED, types: [{ afterMs: 0, letters: 1 }] }
const ASKED_TWICE: TerminalPlan = { ...ASKED, sizes: [0, 3] }
/** Somebody waits for what the page types. */
const READ: TerminalPlan = { ...ASKED, reads: true, groups: [0, 0] }
/** Until the page has asked for the first of them, and until it has asked for both. */
const [FIRST_MS, BOTH_MS] = [2, 5] as const
/**
 * The writer stands still with the lock until the page has typed and asked for a size. So the writer sees to both when it has given
 * the lock back. There it ends before each access, or stands still until the page has asked for another size.
 */
class Served extends LockOrders<TerminalPlan> {
  *all(): Generator<Case<TerminalPlan>> {
    for (const plan of [SIZED, ASKED, READ])
      for (const [held, own] of this.serves(plan))
        yield this.caseWith([], { plan, pauses: [held], deaths: [[WRITER, own]] })
    for (const [held, own] of this.serves(ASKED))
      yield this.caseWith([], { plan: ASKED_TWICE, pauses: [held, [WRITER, own, BOTH_MS]] })
  }
  /** Where the writer stands still with the lock, and each of its accesses from when it gives that back until it has seen to the page. */
  private serves(plan: TerminalPlan): readonly (readonly [held: Pause, own: number])[] {
    this.look([], { plan })
    const held: Pause = [WRITER, this.takes(WRITER)!.own + 1, FIRST_MS]
    this.look([], { plan, pauses: [held] })
    const gives = this.givesBack(WRITER)!
    const last = this.givesBack(WRITER, gives.step)!
    return this.accessesOf(WRITER, gives.step)
      .filter(({ step }) => step <= last.step + 1)
      .map(({ own }) => [held, own])
  }
}
const STOP = { afterMs: 0, letters: 0, key: Key.STOP }
const START = { afterMs: 20, letters: 0, key: Key.START }
/** A key stops the output, and others come before it goes on. */
const MUTES: TerminalPlan = {
  ...ONE,
  writers: [writer(2 * LONG)],
  types: [STOP, { afterMs: 0, letters: 3 }, START],
}
/** The shell throws the input away, with new settings or without, and the page types the key that interrupts a little later. */
const dropsWith = (what: Asks, value: number): TerminalPlan => ({
  ...ONE,
  writers: [writer(LONG)],
  asks: [{ afterMs: 0, what, value }],
  types: [{ afterMs: 1, letters: 0, key: Key.INTERRUPT }],
})
const FRESH = dropsWith(Asks.FRESH, Mode.SILENT)
const DROPS = dropsWith(Asks.DROP, Flush.INPUT)
/** Somebody stands still each time it has just got the lock. The page types meanwhile, and the terminal looks at all keys at once. */
class HeldUp extends LockOrders<TerminalPlan> {
  *all(plan: TerminalPlan, who: number): Generator<Case<TerminalPlan>> {
    this.look([], { plan })
    for (const { own } of this.allTakes(who))
      yield this.caseWith([], { plan, pauses: [[who, own + 1, BOTH_MS]] })
  }
}
/** A writer finds no room. In that try it stands still before each of its accesses, until the page has taken all that was printed. */
class OutOfRoom extends LockOrders<TerminalPlan> {
  *all(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    this.look([], { plan })
    const sleeps = this.noted(WRITER, Called.SLEEPS)!.step
    const begins = this.allTakes(WRITER).findLast(({ step }) => step < sleeps)!.step
    for (const { own, step } of this.accessesOf(WRITER, begins)) {
      if (step > sleeps) return
      yield this.caseWith([], { plan, pauses: [[WRITER, own, BOTH_MS]] })
    }
  }
}
/** Until the writer begins, the page stands still before each of its accesses. The writer prints then, and all leave the terminal. */
class LateLook extends LockOrders<TerminalPlan> {
  *all(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    this.look([], { plan })
    const begins = this.noted(WRITER, N.BEGINS)!.step
    for (const { own, step } of this.accessesOf(PAGE)) {
      if (step > begins) return
      yield this.caseWith([], { plan, pauses: [[PAGE, own, BOTH_MS]] })
    }
  }
}
/** More than the ring for typed keys holds, and a program that reads all of it. The page types the rest as soon as it hears of room. */
const PASTE: TerminalPlan = {
  ...ONE,
  reads: true,
  groups: [0, 0],
  mode: Mode.KEYS,
  types: [{ afterMs: 0, letters: 9000, isOpen: true }],
}
/** When somebody types on, and how long it takes until that is over, from any moment in which the writer takes the first keys. */
const [TYPES_ON_MS, TYPED_MS] = [50, 60] as const
/** Somebody types on. So the page looks for room while nobody has told it of any. */
const LONGER: TerminalPlan = {
  ...PASTE,
  types: PASTE.types.concat({ afterMs: TYPES_ON_MS, letters: 3, isOpen: true }),
}
/**
 * The writer stands still with the lock until the page has filled the ring for typed keys. So the writer takes the first of them when
 * it has given the lock back. From the last of these on it stands still before each access, until the page has typed wherever it finds
 * room, and ends at the next one.
 */
class TypedOver extends LockOrders<TerminalPlan> {
  *all(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    this.look([], { plan })
    const held: Pause = [WRITER, this.takes(WRITER)!.own + 1, FIRST_MS]
    this.look([], { plan, pauses: [held] })
    for (const { own } of this.lastOfFirstKeys())
      yield this.caseWith([], {
        plan,
        pauses: [held, [WRITER, own, TYPED_MS]],
        deaths: [[WRITER, own + 1]],
      })
  }
  /** From when it has taken the last key of its first change until it has given the lock back, and told whom it had to. */
  private lastOfFirstKeys(): readonly Access[] {
    const first = this.noted(WRITER, Saw.RAW)!
    const counts = this.noted(WRITER, Saw.WHOLE, first.step)!
    const isLastKey = ({ actor, kind, step }: Note): boolean =>
      actor === WRITER && kind === (Saw.RAW as number) && step <= counts.step
    const { step: from } = this.notes.findLast(isLastKey)!
    const gives = this.givesBack(WRITER, counts.step)!
    const { step: to } = this.takes(WRITER, gives.step) ?? gives
    return this.accessesOf(WRITER, from - 1).filter(({ step }) => step <= to)
  }
}
/** A program is stopped, and one in another group has not begun when the shell ends. */
const STOPPED: TerminalPlan = {
  ...ONE,
  writers: [writer(1), writer(1)],
  groups: [0, 1],
  sends: [{ to: 0, afterMs: 0, signal: Signal.STOP }],
}
/** Longer than the shell takes. */
const NOT_BEGUN: Pause = [WRITER + 1, 1, 5]

/** `suite` has one of the two cores. */
export function terminalSearchesOf(suite: ThreadSuite<TerminalPlan>) {
  const dropSearch = (plan: TerminalPlan): Search =>
    searchOf(suite, [SEEN_FIRST], (runner) =>
      new HeldUp(runner, suite, plan, PAGE).all(plan, actorFor(shellOf(plan))),
    )
  return {
    "every-end-of-a-writer": everyEndOf(suite, {
      plans: [ONE],
      mortal: WRITER,
      first: WRITER,
      reaches: [TOLD_LATER],
    }),
    "every-end-of-a-writer-while-another-waits": everyEndOf(suite, {
      plans: [TWO],
      mortal: WRITER,
      first: WRITER,
      reaches: [TOLD_LATER, TerminalMoment.BROKEN],
    }),
    "every-end-of-a-writer-before-keys": everyEndOf(suite, {
      plans: [LATE],
      mortal: WRITER,
      first: WRITER,
      reaches: [TOLD_LATER],
    }),
    "a-writer-that-sees-to-the-page": searchOf(suite, [TerminalMoment.UNDONE], (runner) =>
      new Served(runner, suite, ASKED, PAGE).all(),
    ),
    "every-stop-of-a-writer-without-room": searchOf(suite, [TerminalMoment.FULL], (runner) =>
      new OutOfRoom(runner, suite, FULL, PAGE).all(FULL),
    ),
    "every-stop-of-the-page-in-its-first-look": searchOf(suite, [SHOWN_LATE], (runner) =>
      new LateLook(runner, suite, ONE, PAGE).all(ONE),
    ),
    "a-paste-longer-than-its-ring": searchOf(
      suite,
      [TerminalMoment.UNDONE],
      ...[PASTE, LONGER].map(
        (plan) => (runner: ThreadRunner<TerminalPlan>) =>
          new TypedOver(runner, suite, plan, PAGE).all(plan),
      ),
    ),
    "keys-after-the-output-is-stopped": searchOf(suite, [MUTED], (runner) =>
      new HeldUp(runner, suite, MUTES, PAGE).all(MUTES, WRITER),
    ),
    "keys-while-the-settings-change": dropSearch(FRESH),
    "keys-while-the-input-is-thrown-away": dropSearch(DROPS),
    "every-end-of-a-shell": everyEndOf(suite, {
      plans: [STOPPED],
      mortal: actorFor(shellOf(STOPPED)),
      first: actorFor(senderOf(STOPPED)),
      pauses: [NOT_BEGUN],
      reaches: [HUNG_UP],
    }),
  }
}
