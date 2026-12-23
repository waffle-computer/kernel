import { LockTaken } from "../shared/lock.ts"
import type { SharedStore } from "../shared/shared-store.ts"

/**
 * Work of a page beside Workers that change the same store. A call of a page never waits for the lock. So it takes the
 * lock ahead, and does all of the work again when somebody else came between two of its steps.
 */
export async function patiently<T>({ lock }: SharedStore, work: () => T): Promise<T> {
  for (;;) {
    await lock.takeAsync()
    try {
      return work()
    } catch (error) {
      if (!(error instanceof LockTaken)) throw error
    }
  }
}
