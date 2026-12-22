import type { SharedMemoryPlatform } from "./platform.js"
import type { RuntimeReservations } from "./reservations.js"

type Subscribe = (publish: (reservedBytes: number) => void) => () => void
type WatchCapacity = (notify: () => void) => () => void

// A later open changes page admission and every snapshot, but each handle keeps its declaration.
const budgets = new WeakMap<
  RuntimeReservations,
  {
    readonly bytes: number | null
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
    platform.kind === "bounded"
      ? { bytes: platform.budgetBytes, subscribe, watch }
      : { bytes: null, watch },
  )
  return reservations
}

export function runtimeBudgetBytes(reservations: RuntimeReservations): number | null {
  const budget = budgets.get(reservations)
  // Only external reservation implementations need the snapshot. Null means unbounded.
  return budget === undefined ? reservations.snapshot().budgetBytes : budget.bytes
}

/** Only a bounded ledger-issued handle can start a filesystem subscription. */
export function reservationUpdates(reservations: RuntimeReservations): Subscribe | undefined {
  return budgets.get(reservations)?.subscribe
}

/** Collection receipts and aborted reservations. Transfers and wake rollbacks stay silent. */
export function watchReleasedCapacity(reservations: RuntimeReservations, notify: () => void) {
  return budgets.get(reservations)?.watch(notify)
}
