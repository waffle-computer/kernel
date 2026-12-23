/** Builds for tests look whether the lock is used rightly (`lock.ts`). A page can only say so in an error that nobody waits for. */
import { LOCK_MISUSED } from "./src/shared/lock.ts"

/** For `define` in `Bun.build`. Builds for timings leave it out. */
export const CHECKED = { LOCK_CHECKS: "true" }

let isMisused = false
/** For each error that a page reports. After one about the lock this script fails, whatever its own answer is. */
export function noteMisuse(message: string): void {
  if (!message.includes(LOCK_MISUSED)) return
  console.log("WRONG", message)
  if (isMisused) return
  isMisused = true
  process.on("exit", () => {
    process.exitCode = 1
  })
}
