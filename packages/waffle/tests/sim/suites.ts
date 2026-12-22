import { hostSuite } from "./diskfs/host-suite.ts"
import { volumeSuite } from "./diskfs/volume-suite.ts"
import { pipeSuite } from "./proc/pipe-suite.ts"
import { sleepSuite } from "./proc/sleep-suite.ts"
import { terminalSuite } from "./proc/terminal-suite.ts"
import { treeSuite } from "./proc/tree-suite.ts"
import type { Suite } from "./simulator.ts"

export const suites: readonly Suite[] = [
  volumeSuite,
  hostSuite,
  sleepSuite,
  treeSuite,
  pipeSuite,
  terminalSuite,
]
