/** A line is thrown away in the same turn in which the terminal has looked at it, and whoever types the next one stands still. */
import { expect, test } from "bun:test"
import { type Case, judge, ThreadRunner, type ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { MICROSECONDS } from "../../lock/watch.ts"
import { HANG_MS } from "../../seed-tests.ts"
import { Happened } from "../../threads.ts"
import { Called } from "../calls.ts"
import { SOON } from "./idle.ts"
import { actorFor, Asks, Mode, N, PAGE, Saw, shellOf, type TerminalPlan } from "./plan.ts"
import { TerminalProperty } from "./properties.ts"

export const LETTERS = 3
const ASKS_MS = 20
const NEXT_LINE_MS = 100
export const SHUTS_MS = 300
/** Longer than a late wake may take. */
export const HOLDS_MS = (5 * SOON) / MICROSECONDS
/** One reader, and nothing that happens to it. */
export const ALONE: TerminalPlan = {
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
const planWith = (firstMs: number): TerminalPlan => ({
  ...ALONE,
  asks: [{ afterMs: ASKS_MS, what: Asks.FRESH, value: Mode.LINES }],
  types: [
    { afterMs: firstMs, letters: LETTERS },
    { afterMs: NEXT_LINE_MS, letters: LETTERS },
  ],
  shutsAfterMs: SHUTS_MS,
})
const READER = actorFor(0)
const SHELL = actorFor(shellOf(planWith(0)))

class LineDroppedAndNext extends LockOrders<TerminalPlan> {
  constructor(runner: ThreadRunner<TerminalPlan>, suite: ThreadSuite<TerminalPlan>) {
    super(runner, suite, planWith(NEXT_LINE_MS), PAGE)
  }
  /**
   * The reader sleeps. The shell has the lock when the first line is typed, so it looks at that line and throws it away. Then the page
   * has the next line for the reader, and stands still before it takes the reader off its list.
   */
  order(): Case<TerminalPlan> {
    this.look([])
    const asks = this.noted(SHELL, N.ASKS)!
    const has = this.takes(SHELL, asks.step)!
    const holds = [SHELL, has.own + 1, HOLDS_MS] as const
    const plan = planWith(asks.at / MICROSECONDS + HOLDS_MS / 2)
    this.look([], { plan, pauses: [holds] })
    const tells = this.noted(PAGE, Saw.WAITING)!
    const { own } = this.accessesOf(PAGE).find(({ step }) => step === tells.step)!
    return this.caseWith([], { plan, pauses: [holds, [PAGE, own, HOLDS_MS]] })
  }
  /** Says so when the run has come to something else. */
  check(one: Case<TerminalPlan>): void {
    this.look([], one)
    const drops = this.noted(SHELL, Saw.READ)!
    const steps = [
      this.noted(READER, Called.SLEEPS),
      this.noted(PAGE, Saw.TYPED),
      this.noted(SHELL, Saw.EDIT),
      drops,
      this.noted(PAGE, Saw.EDIT, drops?.step),
      this.noted(PAGE, Happened.HELD, drops?.step),
      this.noted(PAGE, Saw.WAITING),
      this.noted(PAGE, Called.CHANGED, this.noted(PAGE, Saw.WAITING)?.step),
      this.noted(READER, N.READS, drops?.step),
      this.noted(READER, N.GOT),
    ].map((note) => note?.step ?? -1)
    // A pause is noted before the access that it holds up, and both may have the same step.
    if (steps.some((step, i) => step < (steps[i - 1] ?? 0)))
      throw new Error(`another order: ${steps.join(", ")}`)
  }
}

/** The fault that leaves out the wake for new keys. */
export const NOT_TOLD = "reader-not-told-of-new-keys"
/** The one that leaves it to whoever changes something next. */
export const NEXT_CHANGE = "reader-told-with-the-next-change"
export const TOO_LATE = {
  property: TerminalProperty.GOES_ON,
  cause: "there were keys for a reader that waited, and nobody told it",
}

export async function violationOf(
  suite: ThreadSuite<TerminalPlan>,
  mutant: string | undefined,
  make: (runner: ThreadRunner<TerminalPlan>) => Case<TerminalPlan>,
) {
  const runner = await ThreadRunner.open(suite, mutant)
  try {
    const one = make(runner)
    return { one, violation: judge(runner.lab, runner.lab.run(one)).violation }
  } finally {
    runner.close()
  }
}

export function testDroppedLine(suite: ThreadSuite<TerminalPlan>): void {
  test(
    `${suite.name}: only a wake that is left out makes a reader late for the line after one that was thrown away`,
    async () => {
      const { one, violation } = await violationOf(suite, undefined, (runner) => {
        const orders = new LineDroppedAndNext(runner, suite)
        const order = orders.order()
        orders.check(order)
        return order
      })
      expect(violation).toBeUndefined()
      const lost = await violationOf(suite, NOT_TOLD, () => one)
      expect(lost.violation).toMatchObject(TOO_LATE)
    },
    HANG_MS,
  )
}
