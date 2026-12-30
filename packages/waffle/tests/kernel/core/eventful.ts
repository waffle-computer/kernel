/** Every comparison Worker already has the event tables used by its imports. */
import { addedTo, watchesFor } from "../../../kernel/core-install.ts"
import { ALL_CHANGES } from "../../../kernel/tables/watches.ts"
import { Flag } from "../../../kernel/tables/events.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { WorkerCalls } from "../../../kernel/worker/task/binding.ts"
import type { World } from "../world.ts"

export function eventsOf({ calls }: Pick<WorkerCalls, "kernel"> & { readonly calls: WorkerCalls }) {
  if (!("fast" in calls)) return undefined
  const { kernel, files } = calls
  return { ...addedTo(kernel), files: watchesFor(kernel, files) }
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
