import { rootSuite } from "./disk/search/roots.ts"
import { type AnySuite, main } from "./engine.ts"
import { beyondInRust } from "./rust/disk-suites.ts"
import { rustSuites } from "./rust/suites.ts"
import { tabsSuite } from "./tabs/suite.ts"

const suites: readonly AnySuite[] = rustSuites.concat(rootSuite, tabsSuite)
await main({ suites, byName: beyondInRust, main: import.meta.path })
