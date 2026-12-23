import { LockTaken, type UnderLock } from "../shared/lock.ts"
import type { SharedStore } from "../shared/shared-store.ts"

/**
 * Work of a page beside Workers that change the same store. A call of a page never waits for the lock. So the work begins
 * with it, and all of it is done again when somebody else came between two of its steps.
 */
export async function patiently<T>(store: SharedStore, work: UnderLock<T>): Promise<T> {
  for (;;) {
    try {
      return await store.whenTaken(work)
    } catch (error) {
      if (!(error instanceof LockTaken)) throw error
    }
  }
}
