import { pages, type WasmPages } from "./platform.js"
import { GroupPlan, type RuntimeReservations } from "./reservations.js"

export type WafflifyReservations = Pick<RuntimeReservations, "admit">
const NO_PROCESS = 0

/** The driver gets a private memory of `maximumPages` for one synchronous call. No backing
 * escapes the call. */
export function withWafflifyMemory<T>(
  reservations: WafflifyReservations,
  maximumPages: WasmPages,
  run: () => T,
): T {
  const ticket = reservations.admit({
    pid: NO_PROCESS,
    executable: "wafflify.wasm",
    group: GroupPlan.NONE,
    controls: false,
    connection: false,
    guest: {
      kind: "declared",
      memories: [{ kind: "private", origin: "imported", initialPages: pages(0), maximumPages }],
    },
  })
  const active = ticket.launched()
  try {
    return run()
  } finally {
    active.stopped()
  }
}
