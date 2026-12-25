import { beyondSuites, diskSuites } from "./disk/suites.ts"
import { main, type Suite } from "./engine.ts"
import { tabsSuite } from "./tabs/suite.ts"

const suites: readonly Suite[] = diskSuites.concat(tabsSuite)
await main({ suites, byName: beyondSuites, main: import.meta.path })
