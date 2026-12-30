/**
 * Tells the kernel how large the memories of programs with threads may become. What is left of the page's limit changes with all that
 * is counted. The kernel's tables count such a memory before a Worker makes it, and the page only once the Worker has told of it, so
 * until then nobody else knows.
 */
import { reservationUpdates, sharedWasmBudgetBytes } from "../../../memory/runtime-budget.ts"
import { PAGE_BYTES } from "../../../memory/wasm-pages.ts"
import type { HostCalls } from "../../core/host-calls.ts"
import type { CountedMemory } from "./counted-memory.ts"

export class PageAllowance {
  /** Pages the kernel and the ledger both count. */
  private told = 0

  constructor(
    private readonly counted: CountedMemory | undefined,
    owner: Pick<HostCalls, "limitMemories">,
  ) {
    const limit = counted ? sharedWasmBudgetBytes(counted.ledger) : null
    if (!counted || limit === null) return
    const listen = reservationUpdates(counted.ledger)
    listen?.((reserved) =>
      owner.limitMemories(this.told + Math.floor((limit - reserved) / PAGE_BYTES)),
    )
  }
  /** A Worker has made a memory that may become so large. Throws when something else has taken the room meanwhile. */
  count(pages: number): void {
    // The ledger publishes synchronously. A refusal leaves only the kernel counting these pages.
    this.told += pages
    try {
      this.counted?.addWasm(pages)
    } catch (error) {
      this.told -= pages
      throw error
    }
  }
}
