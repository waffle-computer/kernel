import type { Files } from "../combined/files.ts"
import { patiently } from "../files/src/bench/patiently.ts"
import { check } from "../files/src/shared/check.ts"

const LOCK_MS = 5000

/** What is wrong with the store itself, asked by a page while the disk Worker goes on with its work. */
export async function auditStore(files: Files): Promise<string[]> {
  if (!(await files.lock.takeAsync(LOCK_MS))) return ["the lock stays taken"]
  files.lock.drop()
  return patiently(files, () => check(files))
}
