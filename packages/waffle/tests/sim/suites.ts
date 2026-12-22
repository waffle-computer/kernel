import { hostSuite } from "./diskfs/host-suite.ts"
import { volumeSuite } from "./diskfs/volume-suite.ts"
import type { Suite } from "./simulator.ts"
import { mirrorsSuite } from "./tabs/mirrors/mirrors-suite.ts"
import { tabsSuite } from "./tabs/tabs-suite.ts"

export const suites: readonly Suite[] = [volumeSuite, hostSuite, tabsSuite, mirrorsSuite]
