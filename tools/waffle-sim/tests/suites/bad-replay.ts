import { main } from "../../cli.ts"
import { type Job, JobKind, WORKER_ARGUMENT } from "../../shard.ts"
import { tally } from "./tally.ts"

const [first, job] = process.argv.slice(2)
await main({ suites: [tally], main: import.meta.path })
/** Runs seeds as it should. Only a process that repeats a failure ends with an error of its own, after its last report. */
if (first === WORKER_ARGUMENT && (JSON.parse(job!) as Job).kind === JobKind.REPLAY)
  process.exitCode = 3
