import { beyondSuites, diskSuites } from "./disk/suites.ts"
import { type AnySuite, main } from "./engine.ts"
import { lockSuites } from "./lock/suites.ts"

const suites: readonly AnySuite[] = lockSuites.concat(diskSuites)
await main({ suites, byName: beyondSuites, main: import.meta.path })
