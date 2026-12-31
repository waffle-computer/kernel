/** Input for a reader that sleeps. Wakes that are left out or late are planted, and somebody stands still where that must not excuse them. */
import { expect, test } from "bun:test"
import type { Case, Pause, ThreadRunner, ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { MICROSECONDS } from "../../lock/watch.ts"
import { HANG_MS } from "../../seed-tests.ts"
import { Called } from "../calls.ts"
import { NOT_TOLD, violationOf } from "./dropped-line-tests.ts"
import { SOON } from "./idle.ts"
import { actorFor, Asks, Mode, N, PAGE, Saw, type TerminalPlan } from "./plan.ts"
import { TerminalProperty } from "./properties.ts"

const [LETTERS, FIRST_LINE_MS, NEXT_LINE_MS, SHUTS_MS] = [3, 20, 100, 300] as const
/** Longer than a late wake may take. */
const HOLDS_MS = (5 * SOON) / MICROSECONDS
const PLAN: TerminalPlan = {
  isChecked: false,
  writers: [],
  reads: true,
  groups: [0],
  mode: Mode.LINES,
  holdsBack: false,
  asks: [],
  types: [
    { afterMs: FIRST_LINE_MS, letters: LETTERS },
    { afterMs: NEXT_LINE_MS, letters: LETTERS },
  ],
  sends: [],
  ends: [],
  mortals: [],
  sizes: [],
  shutsAfterMs: SHUTS_MS,
}
/** Where the page stands still, with the second line. */
enum Held {
  NOWHERE = "nowhere",
  BEFORE_THE_LIST = "before it takes the reader off the list",
  AFTER_THE_LOCK = "between the lock and the wake",
}

class TwoLines extends LockOrders<TerminalPlan> {
  constructor(runner: ThreadRunner<TerminalPlan>, suite: ThreadSuite<TerminalPlan>) {
    super(runner, suite, PLAN, PAGE)
  }
  order(held: Held): Case<TerminalPlan> {
    if (held === Held.NOWHERE) return this.caseWith([])
    this.look([])
    const at = this.stepOf(held)
    const { own } = this.accessesOf(PAGE, at - 1)[0]!
    const pauses: readonly Pause[] = [[PAGE, own, HOLDS_MS]]
    return this.caseWith([], { pauses })
  }
  private stepOf(held: Held): number {
    const typed = this.notes.filter(
      ({ actor, kind }) => actor === PAGE && kind === Number(Saw.TYPED),
    )
    const next = typed.find(({ at }) => at - typed[0]!.at > (NEXT_LINE_MS / 2) * MICROSECONDS)!
    if (held === Held.BEFORE_THE_LIST) return this.noted(PAGE, Saw.WAITING, next.step)!.step
    return this.givesBack(PAGE, this.noted(PAGE, Saw.EDIT, next.step)!.step)!.step + 1
  }
}

const TOO_LATE = {
  property: TerminalProperty.GOES_ON,
  cause: "there were keys for a reader that waited, and nobody told it",
}
const [ONLY_SECOND, NEXT_CHANGE] = [
  "reader-told-only-of-the-second-line",
  "reader-told-with-the-next-change",
] as const
/** The last one finds nobody on the list with the second line. */
const CASES = [
  [undefined, Held.NOWHERE, undefined],
  [undefined, Held.BEFORE_THE_LIST, undefined],
  [undefined, Held.AFTER_THE_LOCK, undefined],
  [NOT_TOLD, Held.AFTER_THE_LOCK, TOO_LATE],
  [ONLY_SECOND, Held.NOWHERE, TOO_LATE],
  [ONLY_SECOND, Held.BEFORE_THE_LIST, TOO_LATE],
  [ONLY_SECOND, Held.AFTER_THE_LOCK, TOO_LATE],
  [NEXT_CHANGE, Held.NOWHERE, TOO_LATE],
  [NEXT_CHANGE, Held.AFTER_THE_LOCK, TOO_LATE],
] as const

interface Story {
  readonly name: string
  /** What makes the reader late in it. */
  readonly mutant: string
  readonly plan: TerminalPlan
  /** Who stands still, by a run without that. */
  readonly pauses: (orders: Told) => readonly Pause[]
}
class Told extends LockOrders<TerminalPlan> {
  constructor(
    runner: ThreadRunner<TerminalPlan>,
    suite: ThreadSuite<TerminalPlan>,
    private readonly story: Story,
  ) {
    super(runner, suite, story.plan, PAGE)
  }
  order(): Case<TerminalPlan> {
    this.look([])
    return this.caseWith([], { pauses: this.story.pauses(this) })
  }
  /** Which one of its own accesses this actor makes first when it has said this. */
  after(who: number, kind: number): number {
    return this.accessesOf(who, this.noted(who, kind)!.step - 1)[0]!.own
  }
  takesAfter(who: number, kind: number): number {
    return this.takes(who, this.noted(who, kind)!.step)!.own
  }
}
/** Looking at so many letters takes longer than a late wake may. */
const LONG_LINE = 300
const STORIES: readonly Story[] = [
  {
    name: "a reader that is held up while others work, and then waits for a line that is there",
    mutant: ONLY_SECOND,
    plan: {
      ...PLAN,
      types: [
        { afterMs: FIRST_LINE_MS, letters: LONG_LINE },
        { afterMs: 10, letters: LETTERS },
      ],
    },
    pauses: (orders) => [[actorFor(0), orders.after(actorFor(0), Called.SLEEPS), 30]],
  },
  {
    name: "a page that is held up when it asks for a size, and has told nobody of a line before that",
    mutant: NEXT_CHANGE,
    plan: {
      ...PLAN,
      mode: Mode.SILENT,
      types: [{ afterMs: FIRST_LINE_MS, letters: LETTERS }],
      sizes: [FIRST_LINE_MS + 1],
    },
    pauses: (orders) => [[PAGE, orders.takesAfter(PAGE, N.RESIZES), HOLDS_MS]],
  },
  {
    name: "letters that new settings let it have",
    mutant: "reader-not-told-of-new-settings",
    plan: {
      ...PLAN,
      types: [
        { afterMs: 10, letters: LETTERS, isOpen: true },
        { afterMs: NEXT_LINE_MS, letters: LETTERS },
      ],
      asks: [{ afterMs: 30, what: Asks.MODE, value: Mode.KEYS }],
    },
    pauses: () => [],
  },
]

export function testLateWakes(suite: ThreadSuite<TerminalPlan>): void {
  for (const [mutant, held, expected] of CASES)
    test(
      `${suite.name}: two lines with ${mutant ?? "no fault"}, and the page is held up ${held}`,
      async () => {
        const { violation } = await violationOf(suite, mutant, (runner) =>
          new TwoLines(runner, suite).order(held),
        )
        if (expected === undefined) return expect(violation).toBeUndefined()
        expect(violation).toMatchObject(expected)
      },
      HANG_MS,
    )
  for (const story of STORIES)
    test(
      `${suite.name}: ${story.name}`,
      async () => {
        const make = (runner: ThreadRunner<TerminalPlan>) => new Told(runner, suite, story).order()
        const right = await violationOf(suite, undefined, make)
        expect(right.violation).toBeUndefined()
        const wrong = await violationOf(suite, story.mutant, make)
        expect(wrong.violation).toMatchObject(TOO_LATE)
      },
      HANG_MS,
    )
}
