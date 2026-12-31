/**
 * The page gives up the system and stands still, and at both of its looks at the lock a Worker has that. Its time is over then. It asks
 * the browser to end the Worker, which gives the lock back or is gone with it, and the page gets it only after that.
 */
import { LAST_LOCK_MS } from "../../../../kernel/page/own/last-lock.ts"
import type { Access, Case, Pause } from "../../engine.ts"
import { LockOrders } from "../lock-orders.ts"
import { Seen } from "../watch.ts"
import { End, type Life, type LivesPlan, N, PAGE } from "./plan.ts"

const HOLDER = 1
const PAGE_AFTER_MS = 3
/** The holder still has the lock when the page comes. */
const HOLDS_FIRST_MS = 20
/** The page stands still until its time is over. Meanwhile the holder rests, and has the lock again before the page goes on. */
const [PAGE_STANDS_MS, RESTS_MS, HOLDS_AGAIN_MS] = [LAST_LOCK_MS + 100, LAST_LOCK_MS, 300] as const
const holder: Life = { times: 2, restMs: RESTS_MS, end: End.NEVER, afterMs: 0, afterSteps: 0 }
export const holderRests: LivesPlan = {
  isChecked: false,
  lives: [[holder]],
  stopMs: PAGE_AFTER_MS,
}
/** The browser stops a Worker some time after `terminate`, in many runs only after its change. */
const SEEDS_MOST = 100

export class GetsLate extends LockOrders<LivesPlan> {
  private readonly pauses: Pause[] = []
  /** Afterwards `notes` are those of a run in which this actor stands still behind that access. */
  private holdAfter({ actor, own }: Access, ms: number): void {
    this.pauses.push([actor, own + 1, ms])
    this.look([], { pauses: this.pauses })
  }
  *all(): Generator<Case<LivesPlan>> {
    const more = { pauses: this.pauses }
    this.look([])
    this.holdAfter(this.takes(HOLDER)!, HOLDS_FIRST_MS)
    this.holdAfter(this.pageAsks(), PAGE_STANDS_MS)
    const has = this.lastTake()
    this.holdAfter(has, HOLDS_AGAIN_MS)
    const gives = this.chooseSeed()
    const steps = this.accessesOf(HOLDER, has.step).filter(({ step }) => step <= gives.step)
    yield this.caseWith([], more)
    for (const { own } of steps) yield this.caseWith([], { ...more, deaths: [[HOLDER, own]] })
  }
  /** The page has found the lock taken, and says there that it waits. */
  private pageAsks(): Access {
    const { step } = this.noted(PAGE, Seen.LOCK, this.noted(PAGE, N.GIVES_UP)!.step)!
    return this.accessesOf(PAGE, step - 1)[0]!
  }
  /** The core in Rust also has the lock before, for a change that is refused. */
  private lastTake(): Access {
    const enters = this.notes.findLast(
      ({ actor, kind }) => actor === HOLDER && kind === (N.ENTER as number),
    )!
    return this.allTakes(HOLDER).findLast(({ step }) => step <= enters.step)!
  }
  /** The holder comes to the end of its change after the page has asked the browser to end it. With that access it gives the lock back. */
  private chooseSeed(): Access {
    for (this.seed = 1; this.seed <= SEEDS_MOST; this.seed++) {
      this.look([], { pauses: this.pauses })
      const asked = this.noted(PAGE, N.TERMINATED)!
      const gives = this.givesBack(HOLDER, asked.step)
      if (gives) return gives
    }
    throw new Error("the browser always stops the holder too early")
  }
}
