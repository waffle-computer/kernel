/** A Worker ends with the lock, and somebody else asks for the lock while the page takes it from there. */
import type { Case } from "../../engine.ts"
import { Happened } from "../../threads.ts"
import { LockOrders } from "../lock-orders.ts"
import { End, type Life, type LivesPlan, N, PAGE } from "./plan.ts"

/** The other one is before it, so that one has made its first change when this one begins. */
const OWNER = 2
/** The page stands still for longer than the other one rests and then looks at the lock before it sleeps. */
const [REST_MS, STANDS_MS] = [5, 20] as const
/** More than it makes. Each order says itself when it ends. */
const UNENDED = 1 << 20
const other: Life = { times: 2, restMs: REST_MS, end: End.NEVER, afterMs: 0, afterSteps: 0 }
const owner: Life = { times: 1, restMs: 0, end: End.ALONE, afterMs: 0, afterSteps: UNENDED }
export const ownerDies: LivesPlan = { isChecked: false, lives: [[other], [owner]] }

/** The owner ends before each access of its change, while the other one rests. */
export class DeadOwner extends LockOrders<LivesPlan> {
  *all(): Generator<Case<LivesPlan>> {
    this.look([])
    // The core in Rust has the lock before that too, for something that is no change of the plan.
    const enters = this.noted(OWNER, N.ENTER)!.step
    const has = this.allTakes(OWNER).findLast(({ step }) => step <= enters)!.step
    const gives = this.givesBack(OWNER, has)!.step
    const inside = this.accessesOf(OWNER, has).filter(({ step }) => step <= gives)
    for (const { own } of inside) yield* this.takenOver({ deaths: [[OWNER, own]] })
  }
  /** The page stands still before each access from when the owner is gone until it has the lock. */
  private *takenOver(dies: Pick<Case<LivesPlan>, "deaths">): Generator<Case<LivesPlan>> {
    this.look([], dies)
    const died = this.noted(OWNER, Happened.DIED)!.step
    const has = this.takes(PAGE, died)!.step
    const steps = this.accessesOf(PAGE, died).filter(({ step }) => step <= has)
    for (const { own } of steps)
      yield this.caseWith([], { ...dies, pauses: [[PAGE, own, STANDS_MS]] })
  }
}
