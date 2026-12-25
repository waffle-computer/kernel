/** A program at the terminal or its shell ends before each of its accesses, while others want to print or somebody types. */
import { Signal } from "../../../kernel/core.ts"
import type { Case, Pause } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { searchOf } from "../../lock/scripted.ts"
import { everyEndOf } from "../every-end.ts"
import {
  actorFor,
  FIRST_PROGRAM,
  Key,
  Mode,
  PAGE,
  senderOf,
  shellOf,
  type TerminalPlan,
  type Writer,
} from "./plan.ts"
import { HUNG_UP, Known, TerminalMoment } from "./properties.ts"
import { terminal } from "./suite.ts"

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
const TWO: TerminalPlan = { ...ONE, writers: [writer(LONG), writer(1)], groups: [0, 0] }

/** The page types and asks for a size at once, or also for another one later. */
const ASKED: TerminalPlan = { ...ONE, types: [{ afterMs: 0, letters: 1 }], sizes: [0] }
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
    for (const plan of [ASKED, READ])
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
/** A program is stopped. One in another group waits for room, because a key has stopped the output for a while. */
const STOPPED: TerminalPlan = {
  ...ONE,
  writers: [writer(1), writer(LONG)],
  groups: [0, 1],
  types: [
    { afterMs: 0, letters: 0, key: Key.STOP },
    { afterMs: 30, letters: 0, key: Key.START },
  ],
  sends: [{ to: 0, afterMs: 0, signal: Signal.STOP }],
}

export const terminalSearches = {
  "every-end-of-a-writer": everyEndOf(terminal, {
    plans: [ONE, TWO],
    mortal: WRITER,
    first: WRITER,
    reaches: [Known.UNTOLD, TerminalMoment.BROKEN],
  }),
  "a-writer-that-sees-to-the-page": searchOf(terminal, [TerminalMoment.UNDONE], (runner) =>
    new Served(runner, terminal, ASKED, PAGE).all(),
  ),
  "every-end-of-a-shell": everyEndOf(terminal, {
    plans: [STOPPED],
    mortal: actorFor(shellOf(STOPPED)),
    first: actorFor(senderOf(STOPPED)),
    reaches: [HUNG_UP],
  }),
}
