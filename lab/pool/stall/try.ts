// bun stall/try.ts [workers] [rings] [memories per turn] [pages] [seconds] [nap ms]
import { stall } from "./ring.ts"

const [workers = 8, rings = 1, perTurn = 1, pages = 130, seconds = 8, napMs = 0] = process.argv.slice(2).map(Number)
console.log(JSON.stringify(await stall({ workers, rings, perTurn, pages, napMs, seconds, start: () => new Worker(new URL("./worker.ts", import.meta.url).href) })))
process.exit(0)
