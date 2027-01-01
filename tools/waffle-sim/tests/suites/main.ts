import { main } from "../../cli.ts"
import { gate } from "./gate.ts"
import { refusals } from "./refusals.ts"
import { tally } from "./tally.ts"
import { threadErrors } from "./thread-errors.ts"

await main({ suites: [tally, gate, refusals, threadErrors], main: import.meta.path })
