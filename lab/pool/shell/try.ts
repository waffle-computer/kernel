// Quick check of the guest path under Bun: bun lab/pool/shell/try.ts [home|away|stay|alone] [fresh] [given] [grow] [N] [--script] [--trace] -- argv...
import { ForkPlacement } from "../guest/worker-host.ts"
import { forkParts } from "../guest/fork.ts"
import { giveMemory } from "../guest/given-memory.ts"
import { buildCompanion, programBytes } from "../harness/companions.ts"
import { FORKING, NAMES } from "../harness/names.ts"
import { growOnDemand } from "./grow.ts"
import { EXPECTED, SCRIPT } from "./script.ts"
import { Kernel } from "../kernel/kernel.ts"
import { G, KERNEL_BYTES, PAGE_OWNER } from "../kernel/layout.ts"

const split = process.argv.includes("--") ? process.argv.indexOf("--") : process.argv.length
const flags = process.argv.slice(2, split)
const argv = flags.includes("--script") ? ["dash", "-c", SCRIPT] : process.argv.slice(split + 1)
const times = Number(flags.find((flag) => /^\d+$/.test(flag)) ?? 1)
const programs = await Promise.all(
  NAMES.map(async (name) => {
    const bytes = await programBytes(name)
    const changed = flags.includes("given") ? giveMemory(bytes) : undefined
    const program = { name, module: await WebAssembly.compile(changed?.bytes ?? bytes), memory: changed?.limits }
    if (!(FORKING as readonly string[]).includes(name)) return program
    return { ...program, fork: forkParts(bytes, await WebAssembly.compile(await buildCompanion(name))) }
  }),
)
const shared = new SharedArrayBuffer(KERNEL_BYTES)
const options = {
  fork: Object.values(ForkPlacement).find((placement) => flags.includes(placement)) ?? ForkPlacement.Home,
  pipeBlocks: flags.includes("alone") ? 16 : undefined,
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
  made.postMessage({ role, shared, worker, programs, files: {}, options, idle: flags.find((flag) => flag.startsWith("--idle="))?.slice(7) ?? "block" })
  await up
  return made
}
const size = flags.includes("alone") ? 1 : Number(flags.find((flag) => flag.startsWith("--workers="))?.slice(10) ?? 8)
await Promise.all(Array.from({ length: size }, (_, i) => start("pool", i + 1)))
if (flags.includes("grow")) growOnDemand(shared, size, (worker) => start("pool", worker))
const driver = await start("driver", 0)
const outcome = new Promise<any>((resolve) => (driver.onmessage = (event) => resolve(event.data)))
driver.postMessage({ argv, times })
/** Resolves once no process has started for some seconds. */
async function stall(): Promise<string> {
  const words = new Int32Array(shared, 0, G.WORDS)
  for (let seen = -1, still = 0; still < 6; still = words[G.NextPid] === seen ? still + 1 : 0) {
    seen = words[G.NextPid]!
    await Bun.sleep(500)
  }
  return `HUNG after ${words[G.NextPid]} processes`
}
const result = await Promise.race([outcome, stall()])
if (typeof result === "string") console.log(new Kernel(shared, PAGE_OWNER).describe().join("\n"))
if (process.env.HOLD) await Bun.sleep(60_000)
if (result.ms) result.ms = result.ms.toSorted((a: number, b: number) => a - b)[result.ms.length >> 1]
if (flags.includes("--script")) console.log(result.output === EXPECTED ? "SCRIPT OK" : "SCRIPT DIFFERS")
console.log(JSON.stringify(result, null, 1))
process.exit(0)
