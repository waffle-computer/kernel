import { main } from "../../cli.ts"
import { tally } from "./tally.ts"

await main({ suites: [tally], main: import.meta.path })
