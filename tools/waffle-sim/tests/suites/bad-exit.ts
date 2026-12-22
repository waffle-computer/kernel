import { main } from "../../cli.ts"
import { tally } from "./tally.ts"

/** Reports everything as it should, and then ends with an error of its own. */
await main({ suites: [tally], main: import.meta.path })
process.exitCode = 3
