// Quick check of the guest path under Bun: bun lab/pool/shell/try.ts [home|away|stay] [fresh] [N] [--script] [--trace] -- argv...
import { ForkPlacement } from "../guest/worker-host.ts"
import { buildCompanion, FORKING, NAMES, programBytes } from "../harness/companions.ts"
import { EXPECTED, SCRIPT } from "./script.ts"
import { KERNEL_BYTES } from "../kernel/layout.ts"

const split = process.argv.includes("--") ? process.argv.indexOf("--") : process.argv.length
const flags = process.argv.slice(2, split)
const argv = flags.includes("--script") ? ["dash", "-c", SCRIPT] : process.argv.slice(split + 1)
const times = Number(flags.find((flag) => /^\d+$/.test(flag)) ?? 1)
const programs = await Promise.all(
  NAMES.map(async (name) => ({
    name,
    module: await WebAssembly.compile(await programBytes(name)),
    companion: (FORKING as readonly string[]).includes(name) ? await WebAssembly.compile(await buildCompanion(name)) : undefined,
  })),
)
const shared = new SharedArrayBuffer(KERNEL_BYTES)
const options = {
  fork: flags.includes("away") ? ForkPlacement.Away : flags.includes("stay") ? ForkPlacement.Stay : ForkPlacement.Home,
  reuse: !flags.includes("fresh"),
  spins: 2000,
  trace: flags.includes("--trace"),
}
const start = async (role: "pool" | "driver", worker: number) => {
  const made = new Worker(new URL("./worker.ts", import.meta.url).href)
  const up = new Promise((resolve, reject) => {
    made.onmessage = resolve
    made.onerror = (event) => reject(new Error(event.message))
  })
  made.postMessage({ role, shared, worker, programs, files: {}, options, idle: "block" })
  await up
  return made
}
await Promise.all([1, 2, 3, 4, 5, 6].map((worker) => start("pool", worker)))
const driver = await start("driver", 0)
const outcome = new Promise<any>((resolve) => (driver.onmessage = (event) => resolve(event.data)))
driver.postMessage({ argv, times })
const result = await Promise.race([outcome, Bun.sleep(6000).then(() => "TIMED OUT")])
if (result.ms) result.ms = result.ms.toSorted((a: number, b: number) => a - b)[result.ms.length >> 1]
if (flags.includes("--script")) console.log(result.output === EXPECTED ? "SCRIPT OK" : "SCRIPT DIFFERS")
console.log(JSON.stringify(result, null, 1))
process.exit(0)
