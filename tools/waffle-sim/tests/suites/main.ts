import { main } from "../../cli.ts"
import { gate } from "./gate.ts"
import { tally } from "./tally.ts"

await main({ suites: [tally, gate], main: import.meta.path })
