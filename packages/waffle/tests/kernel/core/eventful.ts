import { ALL_CHANGES } from "../../../kernel/tables/watches.ts"
import { Flag } from "../../../kernel/tables/events.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { World } from "../world.ts"

/** This process hears of all that happens to a file, or in a directory. */
export function observe({ by }: Pick<World, "by">, task: Task, path: string): void {
  const inotify = by.call(task, "inotify_init1", Flag.NONBLOCK)
  const watch = by.call(task, "inotify_add_watch", inotify, path, ALL_CHANGES)
  if (watch < 0) throw new Error(`nobody can watch ${path}: ${watch}`)
}
