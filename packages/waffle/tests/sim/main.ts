import { beyondSuites, diskSuites } from "./disk/suites.ts"
import { type AnySuite, main } from "./engine.ts"
import { lockSuites } from "./lock/suites.ts"
import { partSuites } from "./parts/suites.ts"
import { beyondInRust } from "./rust/disk-suites.ts"
import { rustSuites } from "./rust/suites.ts"
import { tabsSuite } from "./tabs/suite.ts"

const suites: readonly AnySuite[] = lockSuites.concat(partSuites, diskSuites, tabsSuite)
const byName: readonly AnySuite[] = rustSuites.concat(beyondSuites, beyondInRust)
await main({ suites, byName, main: import.meta.path })
