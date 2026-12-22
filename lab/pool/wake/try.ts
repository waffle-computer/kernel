// The same under Bun: bun wake/try.ts [seconds]
import type { WakeResult } from "./worker.ts"

const seconds = Number(process.argv[2] ?? 8)
const shared = new SharedArrayBuffer(8)
const run = (side: number) =>
  new Promise<WakeResult>((resolve) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url).href)
    worker.onmessage = ({ data }) => resolve(data)
    worker.postMessage({ shared, side, seconds })
  })
console.log(JSON.stringify(await Promise.all([run(0), run(1)])))
process.exit(0)
