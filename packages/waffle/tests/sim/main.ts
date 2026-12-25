import { beyondSuites, diskSuites } from "./disk/suites.ts"
import { type AnySuite, main } from "./engine.ts"
import { lockSuites } from "./lock/suites.ts"
import { partSuites } from "./parts/suites.ts"
import { tabsSuite } from "./tabs/suite.ts"

const suites: readonly AnySuite[] = lockSuites.concat(partSuites, diskSuites, tabsSuite)
await main({ suites, byName: beyondSuites, main: import.meta.path })
