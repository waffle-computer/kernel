import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { newWorker } from "../world.ts"
import { TimedCore } from "./checked.ts"
import type { OwnPage } from "./own-page.ts"

export function clockOf(page: OwnPage): TimedCore {
  const clock = page.core.needed
  if (!(clock instanceof TimedCore)) throw new Error("missing the clock of the page")
  return clock
}

/** The last close has committed when the reaper reads the clock. Let the disk take the lock then. */
export function queueClose(page: OwnPage, handle: number): void {
  const { kernel, at, tasks, store } = page.world
  const { mutex } = newWorker(kernel.memory, at, DISK_OWNER, tasks).kernel
  const clock = clockOf(page)
  clock.beforeTime = () => mutex.take()
  try {
    const result = page.rust.close(handle)
    if (result !== 0) throw new Error(`last close returned ${result}`)
    if (!mutex.held() || !store[Head.DYING]) throw new Error("the disk did not interrupt cleanup")
  } finally {
    clock.beforeTime = undefined
    if (mutex.held()) mutex.drop()
  }
}
