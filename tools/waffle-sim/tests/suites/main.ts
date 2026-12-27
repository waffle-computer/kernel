import { main } from "../../cli.ts"
import { gate } from "./gate.ts"
import { refusals } from "./refusals.ts"
import { tally } from "./tally.ts"

await main({ suites: [tally, gate, refusals], main: import.meta.path })
