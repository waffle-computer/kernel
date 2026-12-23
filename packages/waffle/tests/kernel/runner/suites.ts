/** All suites. A new one needs a line here and a file in `../suites/`. */
import abuse from "../suites/abuse.ts"
import crash from "../suites/crash.ts"
import kills from "../suites/kills.ts"
import lanes from "../suites/lanes.ts"
import programs from "../suites/programs.ts"
import runnerCheck from "../suites/runner-check.ts"
import scripts from "../suites/scripts.ts"
import terminals from "../suites/terminals.ts"
import threads from "../suites/threads.ts"
import type { Suite } from "./suite.ts"

export const SUITES: Readonly<Record<string, Suite>> = {
  programs,
  scripts,
  terminals,
  threads,
  lanes,
  kills,
  crash,
  abuse,
  "runner-check": runnerCheck,
}
/** Those that somebody may ask for. */
export const listed = Object.keys(SUITES).filter((name) => !SUITES[name]!.isHidden)
