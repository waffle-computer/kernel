import type { Files } from "../../packages/waffle/kernel/core.ts"
import { check } from "../../packages/waffle/tests/kernel/audit/store.ts"

const LOCK_MS = 5000

/** What is wrong with the store itself, asked by a page while the disk Worker goes on with its work. */
export async function auditStore(files: Files): Promise<string[]> {
  return (await files.whenTaken(() => check(files), LOCK_MS)) ?? ["the lock stays taken"]
}
