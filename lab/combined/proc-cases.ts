/** Signals and pipes between processes, with what a real system prints. */
import type { Script } from "./file-cases.ts"

export const PROC_CASES: readonly Script[] = [
  ["proc room 1 1", "written\n"],
  ["proc room 100 99", "still waiting\n"],
  ["proc room 100 100", "written\n"],
  ["proc room 4096 4096", "written\n"],
  ["proc room 20000 4096", "written\n"],
  ["proc children 40", "40 collected, 0 nested\n"],
]
