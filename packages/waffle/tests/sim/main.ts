import { beyondSuites, diskSuites } from "./disk/suites.ts"
import { main } from "./engine.ts"

await main({ suites: diskSuites, byName: beyondSuites, main: import.meta.path })
