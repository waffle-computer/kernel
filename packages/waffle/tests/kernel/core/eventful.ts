/** `eventfd`, `timerfd`, `signalfd`, `epoll` and `inotify` in the small kernels of `../world.ts`, which have none by themselves. */
import {
  addEventCalls,
  eventImports,
  type EventTables,
  eventTables,
} from "../../../kernel/core-ts/terminals/event-calls.ts"
import { ALL_CHANGES, type FileWatches } from "../../../kernel/core-ts/terminals/kernel/watches.ts"
import {
  addWatchCalls,
  watchesOn,
  watchImports,
  watchPath,
} from "../../../kernel/core-ts/terminals/watch-calls.ts"
import { F, type Kernel, modules, ROOT_INO, type Task } from "../core.ts"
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
export function observe({ kernel, calls }: World, task: Task, path: string): void {
  const { files } = eventsOf({ kernel, calls })
  const inotify = kernel.fileWord(
    calls.fileOf(task, files.create(task.slot, true, false)),
    F.Target,
  )
  const add = (): number => watchPath(calls.files, files, inotify, ROOT_INO, path, ALL_CHANGES)
  const watch = calls.files.withNames(() => kernel.update(add))
  if (watch < 0) throw new Error(`nobody can watch ${path}: ${watch}`)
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
