import { diskSuites, namedSuites } from "./disk/suites.ts"
import { main } from "./engine.ts"

await main({ suites: diskSuites, byName: namedSuites, main: import.meta.path })
