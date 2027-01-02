/** Sites that start a System directly use the same files as createRuntime. */
import { coreIn } from "../../../kernel/page/system.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { defaultSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { BUNDLED } from "./bundled.ts"

export const pageCore = { core: coreIn(BUNDLED) }

/** A ledger of its own for one system. Without one the page makes no buffers for mapped files. */
export function ownLedger(): {
  readonly ledger: SharedMemoryLedger
  readonly counted: CountedMemory
} {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  return { ledger, counted: new CountedMemory(ledger.openRuntime(defaultSharedMemoryPlatform)) }
}
