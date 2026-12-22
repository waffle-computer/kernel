import { hostSuite } from "./diskfs/host-suite.ts"
import { volumeSuite } from "./diskfs/volume-suite.ts"
import type { Suite } from "./simulator.ts"

export const suites: readonly Suite[] = [volumeSuite, hostSuite]
