/** Who has a descriptor for a process hears of its end. The descriptors are in `terminals/kernel/process-files.ts`. */
import { type Life, MAX_PROCESS_FILES, PROCESS_FILE_BASE, PROCESS_FILES_OPEN, ProcessFile as R } from "../../terminals/kernel/rows.ts"
import type { Kernel } from "./kernel.ts"

/** The process with this number has ended, or nobody can ask for its status any more. The lock is held. */
export function tellOfLife(kernel: Kernel, pid: number, life: Life.Ended | Life.Gone): void {
  const { words } = kernel
  if (words[PROCESS_FILES_OPEN] === 0) return
  for (let file = 0; file < MAX_PROCESS_FILES; file++) {
    const row = PROCESS_FILE_BASE + file * R.WORDS
    // A later process may have the number of one that is gone.
    const isOf = words[row + R.Life] !== 0 && words[row + R.Life]! < life && words[row + R.Pid] === pid
    if (!isOf) continue
    kernel.set(row + R.Life, life)
    kernel.wakeWaiters(row + R.Wait)
  }
}
