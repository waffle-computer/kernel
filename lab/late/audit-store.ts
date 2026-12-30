import type { Files } from "../../packages/waffle/kernel/core.ts"
import { checkHeld } from "../../packages/waffle/tests/kernel/audit/store.ts"

const LOCK_MS = 5000

/** What is wrong with the store itself, asked by a page while the disk Worker goes on with its work. */
export async function auditStore(files: Files, limitMs = LOCK_MS): Promise<string[]> {
  const { lock } = files
  const inspect = (): string[] => {
    try {
      return checkHeld(files)
    } finally {
      lock.drop()
    }
  }
  return (await lock.whenTaken(inspect, limitMs)) ?? ["the lock stays taken"]
}
