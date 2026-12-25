/** `eventfd`, `timerfd`, `signalfd` and `epoll` in the small kernels of `../world.ts`, which have none by themselves. */
import {
  addEventCalls,
  eventImports,
  type EventTables,
  eventTables,
} from "../../../kernel/core-ts/terminals/event-calls.ts"
import { type Kernel, modules } from "../core.ts"
import type { World } from "../world.ts"

/** Each kernel has them once, because the last ones that are made hear of the changes. */
const known = new WeakMap<Kernel, EventTables>()
export function eventsOf({ kernel, calls }: Pick<World, "kernel" | "calls">): EventTables {
  const found = known.get(kernel)
  if (found) return found
  const tables = eventTables(kernel)
  known.set(kernel, tables)
  addEventCalls(calls, tables)
  return tables
}
/** The programs of these kernels have the calls of `event-calls.ts` too, for whoever imports this. */
modules.imports.push((seat, guest, calls) =>
  eventImports(seat, guest, calls, eventsOf({ kernel: calls.kernel, calls })),
)
