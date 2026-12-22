import { crash } from "./supervisor.ts"

const [kills = "60", condemn = "0.3", linger = "yes"] = process.argv.slice(2)
const closed = new WeakMap<Worker, Promise<void>>()
const result = await crash({
  workers: 4,
  kills: Number(kills),
  linger: linger === "yes",
  condemn: Number(condemn),
  useLocks: false,
  seconds: 40,
  start() {
    const worker = new Worker(new URL("./worker.ts", import.meta.url).href)
    closed.set(worker, new Promise((resolve) => worker.addEventListener("close", () => resolve())))
    return worker
  },
  gone: (worker) => closed.get(worker)!,
})
console.log(JSON.stringify(result, null, 1))
process.exit(result.failures.length ? 1 : 0)
