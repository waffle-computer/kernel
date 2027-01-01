/**
 * Orders in which somebody only tidies up, and the rules must not take that for more. Each holds an actor until another one has got
 * to a named point, and finds that point in a run before. So it stays the same order when a call or the lock takes other steps.
 */
import { LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { Flush } from "../../../kernel/tables/termios.ts"
import { type Access, type Case, Op, type ThreadRunner, type ThreadSuite } from "../engine.ts"
import { LockOrders, type Script } from "../lock/lock-orders.ts"
import { LOCK, MICROSECONDS, Seen } from "../lock/watch.ts"
import { Called } from "../parts/calls.ts"
import { type Cut, type FastPlan, N as Fast, pageOf, VICTIM } from "../parts/fast/plan.ts"
import { SOON } from "../parts/terminal/idle.ts"
import {
  actorFor,
  Asks,
  Mode,
  N as Terminal,
  PAGE,
  Saw,
  shellOf,
  type TerminalPlan,
} from "../parts/terminal/plan.ts"
import { Happened } from "../threads.ts"

/** The first worker is the one that is cut off. */
const HEIR = VICTIM + 1
/** Every fourth Worker, about, goes on for long after `terminate`. */
const SEEDS_MOST = 100

/**
 * The page gives up the system. Before it gives the lock back, the victim finds that taken in Rust, and stops where it asks for the
 * lock again in TypeScript. When the page is through, the victim wins the lock, and is cut off where it would give it back.
 * Another one may have seen the page with the lock, and only then says that it waits. It finds the victim's number there.
 */
export class CutAfterShutdown extends LockOrders<FastPlan> {
  private readonly page: number
  private constructor(
    runner: ThreadRunner<FastPlan>,
    suite: ThreadSuite<FastPlan>,
    private readonly shutdown: FastPlan,
  ) {
    super(runner, suite, shutdown, pageOf(shutdown))
    this.page = pageOf(shutdown)
  }
  static readonly alone = (runner: ThreadRunner<FastPlan>, suite: ThreadSuite<FastPlan>) =>
    new CutAfterShutdown(runner, suite, shutdownOf(1))
  static readonly besideAnother = (runner: ThreadRunner<FastPlan>, suite: ThreadSuite<FastPlan>) =>
    new CutAfterShutdown(runner, suite, shutdownOf(2))

  /** The victim gives the lock back, if the code under test does that. */
  uncut(): Case<FastPlan> {
    return this.untilAllAreDone(this.script())
  }
  /** End the Worker just after it wins. Give abandon time to run without asking for retirement first. */
  ended(): Case<FastPlan> {
    const one = this.uncut()
    const won = this.takes(VICTIM, this.noted(this.page, Fast.GIVEN_UP)!.step)!
    const cleanupSteps = 100
    return {
      ...one,
      plan: { ...one.plan, asks: false },
      deaths: [[VICTIM, won.own + 1, cleanupSteps]],
    }
  }
  cut(): Case<FastPlan> {
    const script = this.script()
    this.untilAllAreDone(script)
    const { step: givenUp } = this.noted(this.page, Fast.GIVEN_UP)!
    const gives = this.givesBack(VICTIM, this.takes(VICTIM, givenUp)!.step)!
    const accesses = this.accessesOf(VICTIM)
    // A cut counts from where the round begins. One before its first access tells where that is.
    this.look(script, { plan: this.withCut(0) })
    const { step: begins } = this.noted(VICTIM, Happened.CUT_OFF)!
    const first = accesses.find(({ step }) => step === begins)!
    return this.untilAllAreDone(script, { plan: this.withCut(gives.own - first.own) })
  }
  private withCut(steps: number): FastPlan {
    const cut: Cut = { worker: VICTIM, round: 0, steps }
    return { ...this.shutdown, cut }
  }
  private script(): Script {
    const { page } = this
    this.look([])
    const gives = this.givesBack(page, this.noted(page, Seen.MARK)!.step)!.own
    if (this.shutdown.workers === 1) {
      const swap = this.lastBeforeItAsks([[page, gives, VICTIM]], VICTIM, Op.CHANGE)
      return [
        [page, gives, VICTIM],
        [VICTIM, swap, page],
      ]
    }
    const look = this.lastBeforeItAsks([[page, gives, HEIR]], HEIR, Op.LOAD)
    const others: Script = [
      [page, gives, HEIR],
      [HEIR, look, VICTIM],
    ]
    return others.concat([[VICTIM, this.lastBeforeItAsks(others, VICTIM, Op.CHANGE), page]])
  }
  /** The last access of this kind to the lock before `who` notes there that it waits, while the page has it. */
  private lastBeforeItAsks(script: Script, who: number, kind: number): number {
    this.look(script)
    const asks = this.noted(who, Seen.LOCK)!
    if ((asks.b & LOCK_WAITERS) === 0) throw new Error("the page does not have the lock then")
    const isIt = ({ op, address, step }: Access): boolean =>
      op === kind && address === LOCK && step < asks.step
    return this.accessesOf(who).findLast(isIt)!.own
  }
  /**
   * With a seed for which the browser stops the victim only after all are done, and the other one not before it sleeps. Afterwards
   * `notes` are those of that run.
   */
  private untilAllAreDone(script: Script, more?: Partial<Case<FastPlan>>): Case<FastPlan> {
    for (this.seed = 1; this.seed <= SEEDS_MOST; this.seed++) {
      this.look(script, more)
      const isTooEarly = this.noted(HEIR, Happened.DIED) && !this.noted(HEIR, Seen.SLEEPS)
      if (!isTooEarly && !this.noted(VICTIM, Happened.DIED)) return this.caseWith(script, more)
    }
    throw new Error("the browser always stops a Worker too early")
  }
}
const shutdownOf = (workers: number): FastPlan => ({
  isChecked: false,
  workers,
  times: 1,
  after: 0,
  givesUp: true,
  asks: true,
})

/** Of each line, without the new line. */
export const LETTERS = 3
/** By then the reader sleeps. */
const FIRST_LINE_MS = 20
/** Long after all that a run is about, for what has no place in it yet. */
const LATER_MS = 500
/** The reader's own sleep for the lock has a longer limit, and the rule for a late wake a shorter one. */
const SHELL_HOLDS_MS = (5 * SOON) / MICROSECONDS
const lines = (secondMs: number, shellMs: number): TerminalPlan => ({
  isChecked: false,
  writers: [],
  reads: true,
  groups: [0],
  mode: Mode.LINES,
  holdsBack: false,
  asks: [{ afterMs: shellMs, what: Asks.DROP, value: Flush.OUTPUT }],
  types: [
    { afterMs: FIRST_LINE_MS, letters: LETTERS },
    { afterMs: secondMs, letters: LETTERS },
  ],
  sends: [],
  ends: [],
  mortals: [],
  sizes: [],
})
export const READER = actorFor(0)
export const SHELL = actorFor(shellOf(lines(0, 0)))

/**
 * The reader has slept, takes the first line and stands still when it has given the lock back. The page types the next line. Then the
 * shell takes the lock and stands still with it. The reader says what it got, and needs the lock to tidy up.
 */
export class HeldDuringCleanup extends LockOrders<TerminalPlan> {
  constructor(runner: ThreadRunner<TerminalPlan>, suite: ThreadSuite<TerminalPlan>) {
    super(runner, suite, lines(LATER_MS, LATER_MS), PAGE)
  }
  /** `unlocked` is the step with which the reader gives the lock back after the first line. */
  order(): { readonly one: Case<TerminalPlan>; readonly unlocked: number } {
    this.look([])
    const typed = this.noted(PAGE, Saw.TYPED)!
    const sleeps = this.noted(READER, Called.SLEEPS)
    if (!sleeps || sleeps.step > typed.step)
      throw new Error("the reader does not wait for the first line")
    const takes = this.noted(READER, Saw.READ)!
    const { step: unlocked } = this.givesBack(READER, takes.step)!
    const stands = this.accessesOf(READER, unlocked)[0]!
    if (stands.step > this.noted(READER, Terminal.GOT)!.step)
      throw new Error("nobody can come between the lock and what the reader says")
    const unlockedAt = this.timeOf(unlocked)
    const secondMs = this.after(typed.at, unlockedAt)

    const waits = [READER, stands.own, LATER_MS / 2] as const
    this.look([], { plan: lines(secondMs, LATER_MS), pauses: [waits] })
    const comes = this.noted(PAGE, Saw.EDIT, unlocked)!
    const free = this.timeOf(this.givesBack(PAGE, comes.step)!.step)
    const plan = lines(secondMs, this.after(this.noted(SHELL, Terminal.BEGINS)!.at, free))

    this.look([], { plan, pauses: [waits] })
    const has = this.takes(SHELL, this.noted(SHELL, Terminal.ASKS)!.step)!
    const readerMs = this.after(unlockedAt, this.timeOf(has.step))
    const one = this.caseWith([], {
      plan,
      pauses: [
        [READER, stands.own, readerMs],
        [SHELL, has.own + 1, SHELL_HOLDS_MS],
      ],
    })
    return { one, unlocked }
  }
  /** So many milliseconds from one time to just behind another one. */
  private after(from: number, to: number): number {
    return (to - from) / MICROSECONDS + 1
  }
  private timeOf(step: number): number {
    return this.notes.find((note) => note.step === step)!.at
  }
}
