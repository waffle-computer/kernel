import { beyondSuites, diskSuites } from "./disk/suites.ts"
import { main } from "./engine.ts"

await main({ suites: diskSuites.concat(beyondSuites), main: import.meta.path })
