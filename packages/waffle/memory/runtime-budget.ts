import type { SharedMemoryPlatform } from "./platform.js"
import type { RuntimeReservations } from "./reservations.js"

type Subscribe = (publish: (reservedBytes: number) => void) => () => void
type WatchCapacity = (notify: () => void) => () => void

// A later open changes page admission and every snapshot, but each handle keeps its declaration.
const budgets = new WeakMap<
  RuntimeReservations,
  {
    readonly platform: SharedMemoryPlatform
    readonly subscribe?: Subscribe
    readonly watch: WatchCapacity
  }
>()

export function withRuntimeBudget(
  platform: SharedMemoryPlatform,
  subscribe: Subscribe,
  watch: WatchCapacity,
  reservations: RuntimeReservations,
): RuntimeReservations {
  budgets.set(
    reservations,
    platform.kind === "bounded" ? { platform, subscribe, watch } : { platform, watch },
  )
  return reservations
}

/** A declaration can limit fixed buffers without limiting the kernel's shared Wasm memories. */
export function sharedWasmBudgetBytes(reservations: RuntimeReservations): number | null {
  const platform = budgets.get(reservations)?.platform ?? reservations.snapshot().platform
  return platform.kind === "bounded" && platform.counts.sharedMemory ? platform.budgetBytes : null
}

/** Only a bounded ledger-issued handle can start a filesystem subscription. */
export function reservationUpdates(reservations: RuntimeReservations): Subscribe | undefined {
  return budgets.get(reservations)?.subscribe
}

/** Collection receipts and aborted reservations. Transfers and wake rollbacks stay silent. */
export function watchReleasedCapacity(reservations: RuntimeReservations, notify: () => void) {
  return budgets.get(reservations)?.watch(notify)
}
