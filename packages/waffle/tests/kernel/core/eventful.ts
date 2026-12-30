/** `eventfd`, `timerfd`, `signalfd`, `epoll` and `inotify` in the small kernels of `../world.ts`, which have none by themselves. */
import {
  addEventCalls,
  eventImports,
  type EventTables,
  eventTables,
} from "../../../kernel/core-ts/terminals/event-calls.ts"
import { ALL_CHANGES } from "../../../kernel/tables/watches.ts"
import type { FileWatches } from "../../../kernel/core-ts/terminals/kernel/watches.ts"
import {
  addWatchCalls,
  watchesOn,
  watchImports,
} from "../../../kernel/core-ts/terminals/watch-calls.ts"
import { Flag } from "../../../kernel/tables/events.ts"
import type { Kernel } from "../core.ts"
import { modules } from "../../../kernel/modules.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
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
/** A Worker tells those who watch files only when it knows of them, and each stop has a new Worker. */
export function telling<Caller extends { readonly world: World }>(caller: Caller): Caller {
  eventsOf(caller.world)
  return caller
}
/** This process hears of all that happens to a file, or in a directory. */
export function observe({ by }: Pick<World, "by">, task: Task, path: string): void {
  const inotify = by.call(task, "inotify_init1", Flag.NONBLOCK)
  const watch = by.call(task, "inotify_add_watch", inotify, path, ALL_CHANGES)
  if (watch < 0) throw new Error(`nobody can watch ${path}: ${watch}`)
}
modules.imports.push((seat, guest, calls) => {
  const tables = eventsOf({ kernel: calls.kernel, calls })
  return {
    ...eventImports(seat, guest, calls, tables),
    ...watchImports(seat, guest, calls, tables.files),
  }
})
