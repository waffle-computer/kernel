/**
 * The page's end of `SharedAllowance`. What is left of the page's limit changes with all that is counted. What Workers have taken
 * for the memories of programs is counted only once they have told of it, so until then it is in both numbers.
 */
import { reservationUpdates, runtimeBudgetBytes } from "../../../memory/runtime-budget.ts"
import { PAGE_BYTES } from "../../../memory/wasm-pages.ts"
import {
  makeAllowance,
  SharedAllowance,
  UNLIMITED,
} from "../../worker/instances/shared-allowance.ts"
import type { CountedMemory } from "./counted-memory.ts"

export class PageAllowance {
  readonly words = makeAllowance()
  private readonly shared = new SharedAllowance(this.words)
  /** What Workers have told of, in pages. */
  private told = 0

  /** Throws when not even the words of it fit. */
  constructor(private readonly counted: CountedMemory | undefined) {
    counted?.add(this.words.byteLength)
    this.follow()
  }
  private follow(): void {
    const { counted, shared } = this
    const limit = counted ? runtimeBudgetBytes(counted.ledger) : null
    if (!counted || limit === null) return shared.allow(UNLIMITED)
    const listen = reservationUpdates(counted.ledger)
    listen?.((reserved) => shared.allow(this.told + Math.floor((limit - reserved) / PAGE_BYTES)))
  }
  /** A Worker has made a memory that may become so large. Throws when something else has taken the room meanwhile. */
  count(pages: number): void {
    this.told += pages
    this.counted?.add(pages * PAGE_BYTES)
  }
  /** `worker` is gone, and with it all processes for which it kept some. */
  lose(worker: number): void {
    this.shared.lose(worker)
  }
}
