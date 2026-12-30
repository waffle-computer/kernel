import { LANES } from "../../kernel/tables/layout.ts"
import { isDirty } from "../../kernel/tables/disk.ts"
import { LockKeeper, type Tables } from "./lock-keeper.ts"
import type { WorkerFiles } from "../../kernel/core/host/worker-files.ts"
import { checkHeld } from "./audit/store.ts"

const LOCK_MS = 5000

/** What is wrong with the store itself, asked by a page while the disk Worker goes on with its work. */
export async function auditStore(
  files: Pick<WorkerFiles, "memory" | "at" | "w" | "lock">,
  limitMs = LOCK_MS,
): Promise<string[]> {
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

/** Tabs here never start lanes. Stand in for the absent Worker only after taking its lock. */
export function stopIfUnsaved(tables: Tables, words: Int32Array): LockKeeper | undefined {
  const worker = new LockKeeper(tables, LANES)
  if (!worker.tryTake()) return undefined
  if (isDirty(words)) return worker
  worker.drop()
  return undefined
}
