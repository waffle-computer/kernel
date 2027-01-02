/** The page looks for notes at the end, while the shell is between the first typed keys and the rest of them. */
import { expect, test } from "bun:test"
import { KernelRows } from "../../../kernel/core.ts"
import type { Access, Case, Pause, ThreadRunner, ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { HANG_MS } from "../../seed-tests.ts"
import { violationOf } from "./dropped-line-tests.ts"
import { actorFor, Asks, Mode, N, PAGE, shellOf, type TerminalPlan } from "./plan.ts"
import { KEYS_AT_ONCE } from "./tables.ts"

const { G } = KernelRows
/** By then the writer is through and buried, so the end of the shell is the last one. */
const ASKS_MS = 50
/** The shell ends with the lock, and the page types meanwhile. */
const [TYPES_MS, ENDS_FOR_MS] = [100, 100] as const
/** Longer than the page takes to see that all programs are over. */
const FIRST_KEYS_MS = 200
/** Longer than the page takes to look for the lock again. */
const BETWEEN_MS = 20
/** The page goes on only when the shell has the lock again. */
const PAGE_MS = 2 * BETWEEN_MS
/** Longer than the page needs for all that is left. */
const LAST_KEYS_MS = 500
const PLAN: TerminalPlan = {
  isChecked: false,
  writers: [{ calls: [1], polls: false }],
  reads: false,
  groups: [0],
  mode: Mode.SILENT,
  holdsBack: false,
  asks: [{ afterMs: ASKS_MS, what: Asks.MODE, value: Mode.SILENT }],
  // With the new line these are more than anybody looks at in one go.
  types: [{ afterMs: TYPES_MS, letters: KEYS_AT_ONCE }],
  sends: [],
  ends: [],
  mortals: [],
  sizes: [],
}
const SHELL = actorFor(shellOf(PLAN))

class BetweenTwoGoes extends LockOrders<TerminalPlan> {
  private readonly pauses: Pause[] = []
  constructor(runner: ThreadRunner<TerminalPlan>, suite: ThreadSuite<TerminalPlan>) {
    super(runner, suite, PLAN, PAGE)
  }
  /** Each pause is found in a run with those before it. */
  order(): Case<TerminalPlan> {
    this.look([])
    const ends = this.takes(SHELL, this.noted(SHELL, N.DONE)!.step)!
    this.holdAfter(ends, ENDS_FOR_MS)
    const first = this.takesNote("the first keys", this.givesBack(SHELL, ends.step)!.step)
    this.holdAfter(first, FIRST_KEYS_MS)
    const between = this.givesBack(SHELL, first.step)!
    this.holdAfter(between, BETWEEN_MS)
    const looks = this.takes(PAGE, between.step)!
    const looked = this.givesBack(PAGE, looks.step)!
    this.holdAfter(looked, PAGE_MS)
    const second = this.takesNote("the rest of the keys", between.step)
    this.holdAfter(second, LAST_KEYS_MS)
    const steps = [first, between, looks, looked, second, this.noted(PAGE, N.SIZE)!]
    if (steps.some(({ step }, i) => i > 0 && step <= steps[i - 1]!.step))
      throw new Error(`another order: ${steps.map(({ step }) => step).join(", ")}`)
    return this.caseWith([], { pauses: this.pauses })
  }
  /** The shell takes the lock and then the note. */
  private takesNote(wanted: string, after: number): Access {
    const taken = this.takes(SHELL, after)
    const accesses = taken ? this.accessesOf(SHELL, taken.step) : []
    const note = accesses.find(({ address }) => address === Number(G.Notes))
    if (!note) throw new Error(`the shell never comes back for ${wanted} after step ${after}`)
    return note
  }
  /** Afterwards `notes` are those of a run in which this actor stands still behind that access. */
  private holdAfter({ actor, own }: Access, ms: number): void {
    this.pauses.push([actor, own + 1, ms])
    this.look([], { pauses: this.pauses })
  }
}

export function testLastNote(suite: ThreadSuite<TerminalPlan>): void {
  test(
    `${suite.name}: the page waits for the rest of the keys when it gets the lock between two goes at them`,
    async () => {
      const { violation } = await violationOf(suite, undefined, (runner) =>
        new BetweenTwoGoes(runner, suite).order(),
      )
      expect(violation).toBeUndefined()
    },
    HANG_MS,
  )
}
