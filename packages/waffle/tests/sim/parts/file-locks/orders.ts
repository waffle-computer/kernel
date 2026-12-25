/** Two programs that want each other's bytes. One goes on in the middle of the other one's calls, or that one ends there. */
import { LockKind, LockMode } from "../../../kernel/core.ts"
import type { Case, ThreadSuite } from "../../engine.ts"
import { LockOrders, type Script } from "../../lock/lock-orders.ts"
import { searchOf } from "../../lock/scripted.ts"
import { everyTurnOf } from "../every-turn.ts"
import { type FileLocksPlan, LAST_BYTE, N, type Request, VICTIM } from "./plan.ts"
import { FileLocksMoment } from "./rules.ts"
import { fileLocks } from "./suite.ts"

const WAITER = 1
const request = (mode: LockMode, from: number, to: number): Request => ({
  file: 0,
  mode,
  from,
  to,
  rests: 0,
})
/** It locks everything, gives up a piece from the middle, and then may only read the first bytes. */
const CUTS = [
  request(LockMode.WRITE, 0, LAST_BYTE),
  request(LockMode.NONE, 2, 3),
  request(LockMode.READ, 0, 1),
]
const planFor = (kind: LockKind): FileLocksPlan => ({
  isChecked: false,
  programs: [CUTS, [request(LockMode.WRITE, 0, 0)]].map((requests) => ({ kind, requests })),
  ends: true,
})
const plans = [LockKind.PROCESS, LockKind.FILE, LockKind.FLOCK].map(planFor)

class EveryEnd extends LockOrders<FileLocksPlan> {
  *all(): Generator<Case<FileLocksPlan>> {
    for (const plan of plans) yield* this.endsOf(plan)
  }
  /** The other one asks as soon as the first one has locked everything. When that one has ended before, it asks later. */
  private *endsOf(plan: FileLocksPlan): Generator<Case<FileLocksPlan>> {
    this.look([], { plan })
    const got = this.noted(VICTIM, N.GOT)!
    const script: Script = [[VICTIM, this.accessesOf(VICTIM, got.step)[0]!.own, WAITER]]
    this.look(script, { plan })
    for (const { own } of this.accessesOf(VICTIM))
      yield this.caseWith(script, { plan, deaths: [[VICTIM, own]] })
  }
}

/** Each has one byte and wants the other one. The first program gives its own up before it asks, or does not. */
const turnsFor = (gives: readonly Request[]): FileLocksPlan => ({
  isChecked: false,
  programs: [
    [request(LockMode.WRITE, 0, 0)].concat(gives, request(LockMode.WRITE, 1, 1)),
    [request(LockMode.WRITE, 1, 1), request(LockMode.WRITE, 0, 0)],
  ].map((requests) => ({ kind: LockKind.PROCESS, requests })),
  ends: false,
})

/** Whichever core the suite has. */
export const fileLockSearchesOf = (suite: ThreadSuite<FileLocksPlan>) => ({
  "every-turn-of-two-file-locks": everyTurnOf(suite, {
    plans: [turnsFor([request(LockMode.NONE, 0, 0)]), turnsFor([])],
    first: VICTIM,
    other: WAITER,
    reaches: [FileLocksMoment.WAITED, FileLocksMoment.CIRCLE],
  }),
  "every-end-of-a-lock-change": searchOf(
    suite,
    [FileLocksMoment.WAITED, FileLocksMoment.FREED],
    (runner) => new EveryEnd(runner, suite, plans[0]!, VICTIM).all(),
  ),
})
export const fileLockSearches = fileLockSearchesOf(fileLocks)
