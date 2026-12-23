import { main } from "./engine.ts"
import { beyondSuites, diskSuites } from "./disk/suites.ts"
import { suites } from "./suites.ts"

await main({ suites: suites.concat(diskSuites, beyondSuites), main: import.meta.path })
