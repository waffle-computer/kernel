/** What a page can learn about its runtime: shared memory, errors, stages of the start, and whether the browser can do it at all. */
import type { MemoryDeclaration } from "../../../memory/declarations.ts"
import { pages } from "../../../memory/platform.ts"
import type { ProcessPlan } from "../../../memory/reservations.ts"
import type { Runtime, RuntimeOptions } from "../../../runtime.ts"
import { reservedFor } from "../../worker/settled.ts"
import { MOST_PAGES } from "../../worker/shared-images.ts"
import type { Page } from "./page.ts"

/** It needs nothing of the kernel. */
export { probeRuntimeSupport } from "../../../support.ts"

export type ObserveApi = Pick<Runtime, "sharedMemory">

/** For errors that no call can answer with. What the page's own function throws is dropped. */
export function errorsOf({ onError = console.error }: RuntimeOptions): (error: unknown) => void {
  return (error) => {
    try {
      const answer: unknown = onError(error)
      if (answer instanceof Promise) answer.catch(() => {})
    } catch {
      // Telling it of its own error could go on for ever.
    }
  }
}

/** Programs with threads get memories of one size, whatever they declare, so that the next program can use them too. */
const asMade = (memory: MemoryDeclaration): MemoryDeclaration =>
  memory.kind === "shared" ? { ...memory, maximumPages: pages(reservedFor(MOST_PAGES)) } : memory
/** What the kernel would count for this program. It makes no buffers for the controls of a single one. */
function asCounted(plan: ProcessPlan): ProcessPlan {
  const { guest } = plan
  const own = { ...plan, controls: false }
  if (guest.kind !== "declared") return own
  return { ...own, guest: { ...guest, memories: guest.memories.map(asMade) } }
}
/**
 * The page's list of shared memory is kept anyway, when some is made and when it is given back. It is added up only when somebody
 * asks. It outlives the runtime, whose Workers may have their memory for longer.
 */
export function observeOf({ ending, life }: Page): ObserveApi {
  const { ledger } = life.memory
  return {
    sharedMemory: {
      snapshot: () => ledger.snapshot(),
      check(plan) {
        ending.mustGoOn()
        return ledger.check(asCounted(plan))
      },
    },
  }
}
