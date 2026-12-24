/** `eventfd`, `timerfd`, `signalfd`, `epoll` and `inotify` in the small kernels of `../world.ts`, which have none by themselves. */
import {
  addEventCalls,
  eventImports,
  type EventTables,
  eventTables,
} from "../../../kernel/core-ts/terminals/event-calls.ts"
import type { FileWatches } from "../../../kernel/core-ts/terminals/kernel/watches.ts"
import {
  addWatchCalls,
  watchesOn,
  watchImports,
} from "../../../kernel/core-ts/terminals/watch-calls.ts"
import { type Kernel, modules } from "../core.ts"
import type { World } from "../world.ts"

/** Each kernel has them once, because the last ones that are made hear of the changes. */
export interface Tables extends EventTables {
  readonly files: FileWatches
}
const known = new WeakMap<Kernel, Tables>()
export function eventsOf({ kernel, calls }: Pick<World, "kernel" | "calls">): Tables {
  const found = known.get(kernel)
  if (found) return found
  const tables = { ...eventTables(kernel), files: watchesOn(kernel, calls.files) }
  known.set(kernel, tables)
  addEventCalls(calls, tables)
  addWatchCalls(calls, tables.files)
  return tables
}
// For the programs of kernels that have them by then.
modules.imports.push((seat, guest, calls) => {
  const tables = known.get(calls.kernel)
  if (!tables) return {}
  return {
    ...eventImports(seat, guest, calls, tables),
    ...watchImports(seat, guest, calls, tables.files),
  }
})
