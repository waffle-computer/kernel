/** A program at the terminal that ends before each of its accesses, while others want to print or somebody types. */
import type { Case } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { searchOf } from "../../lock/scripted.ts"
import { everyEndOf } from "../every-end.ts"
import { FIRST_PROGRAM, Mode, PAGE, type TerminalPlan, type Writer } from "./plan.ts"
import { Known, TerminalMoment } from "./properties.ts"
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
/** Until the page has asked for the first of them, and until it has asked for both. */
const [FIRST_MS, BOTH_MS] = [2, 5] as const
/**
 * The writer stands still with the lock until the page has typed and asked for a size. So the writer sees to both when it has given
 * the lock back. There it ends before each access, or stands still until the page has asked for another size.
 */
class Served extends LockOrders<TerminalPlan> {
  *all(): Generator<Case<TerminalPlan>> {
    this.look([])
    const held = [WRITER, this.takes(WRITER)!.own + 1, FIRST_MS] as const
    this.look([], { pauses: [held] })
    const gives = this.givesBack(WRITER)!
    const last = this.givesBack(WRITER, gives.step)!
    const serves = this.accessesOf(WRITER, gives.step).filter(({ step }) => step <= last.step + 1)
    for (const { own } of serves) {
      yield this.caseWith([], { pauses: [held], deaths: [[WRITER, own]] })
      const pauses = [held, [WRITER, own, BOTH_MS]] as const
      yield this.caseWith([], { plan: ASKED_TWICE, pauses })
    }
  }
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
}
