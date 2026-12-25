/** A program that ends before each access of its calls, while another one sleeps until it can have some of the bytes. */
import { LockKind, LockMode } from "../../../kernel/core.ts"
import type { Case } from "../../engine.ts"
import { LockOrders, type Script } from "../../lock/lock-orders.ts"
import { searchOf } from "../../lock/scripted.ts"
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
  kind,
  programs: [CUTS, [request(LockMode.WRITE, 0, 0)]],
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

export const fileLockSearches = {
  "every-end-of-a-lock-change": searchOf(
    fileLocks,
    [FileLocksMoment.WAITED, FileLocksMoment.FREED],
    (runner) => new EveryEnd(runner, fileLocks, plans[0]!, VICTIM).all(),
  ),
}
