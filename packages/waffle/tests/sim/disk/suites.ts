import type { Suite } from "../engine.ts"
import { repairedSuites } from "./repair.ts"
import { fixedSuite, leftOutSuite } from "./search/fixed.ts"
import { lateSuites } from "./search/late.ts"
import { rootSuite } from "./search/roots.ts"
import { turnSuites } from "./search/turns.ts"
import { diskSuite, looseSuites, orderSuite, promptSuite, tornSuites } from "./suite.ts"

const volumes: readonly Suite[] = [diskSuite, promptSuite, orderSuite]
const searches: readonly Suite[] = [rootSuite, fixedSuite, leftOutSuite]

/** Suites in which every seed has to pass. */
export const diskSuites = volumes.concat(tornSuites, lateSuites, turnSuites, searches)
/** The long run's own, and two with more flushes at risk than the volume is made for, which show how it fails then. */
export const namedSuites = (looseSuites as readonly Suite[]).concat(repairedSuites)
