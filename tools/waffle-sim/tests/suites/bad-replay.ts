import { main } from "../../cli.ts"
import { JobKind, WORKER_ARGUMENT } from "../../shard.ts"
import { tally } from "./tally.ts"

const [first, kind] = process.argv.slice(2)
await main({ suites: [tally], main: import.meta.path })
/** Runs seeds as it should. Only a process that repeats a failure ends with an error of its own, after its last report. */
if (first === WORKER_ARGUMENT && kind === JobKind.REPLAY) process.exitCode = 3
