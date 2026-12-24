import { main } from "../../cli.ts"
import { WORKER_ARGUMENT } from "../../shard.ts"
import { tally } from "./tally.ts"

const LONG_MS = 60_000

/** Each process of a campaign says that it has begun, and then does nothing. */
if (process.argv[2] === WORKER_ARGUMENT) {
  console.log("begun")
  await Bun.sleep(LONG_MS)
} else await main({ suites: [tally], main: import.meta.path })
