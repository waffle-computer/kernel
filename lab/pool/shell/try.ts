// Quick check of the guest path under Bun: bun lab/pool/shell/try.ts [home|away|stay|alone] [fresh] [given] [grow] [N] [--script] [--trace] -- argv...
import { ForkPlacement } from "../guest/worker-host.ts"
import { growOnDemand } from "./grow.ts"
import { localPrograms, startLocal } from "./local.ts"
import { EXPECTED, SCRIPT } from "./script.ts"
import { Idle, type Setup } from "./worker.ts"
import { Kernel } from "../kernel/kernel.ts"
import { G, KERNEL_BYTES, PAGE_OWNER } from "../kernel/layout.ts"

const split = process.argv.includes("--") ? process.argv.indexOf("--") : process.argv.length
const flags = process.argv.slice(2, split)
const argv = flags.includes("--script") ? ["dash", "-c", SCRIPT] : process.argv.slice(split + 1)
const times = Number(flags.find((flag) => /^\d+$/.test(flag)) ?? 1)
const programs = await localPrograms(flags.includes("given"))
const shared = new SharedArrayBuffer(KERNEL_BYTES)
const options = {
  fork: Object.values(ForkPlacement).find((placement) => flags.includes(placement)) ?? ForkPlacement.Home,
  pipeBlocks: flags.includes("alone") ? 16 : undefined,
  reuse: !flags.includes("fresh"),
  spins: 2000,
  trace: flags.includes("--trace"),
  napMs: Number(flags.find((flag) => flag.startsWith("--nap="))?.slice(6) ?? 0),
}
const idle = (flags.find((flag) => flag.startsWith("--idle="))?.slice(7) ?? Idle.Block) as Idle
const start = (role: Setup["role"], worker: number) => startLocal({ role, shared, worker, programs, files: {}, options, idle })
const size = flags.includes("alone") ? 1 : Number(flags.find((flag) => flag.startsWith("--workers="))?.slice(10) ?? 8)
await Promise.all(Array.from({ length: size }, (_, i) => start("pool", i + 1)))
if (flags.includes("grow")) growOnDemand(shared, size, (worker) => start("pool", worker))
const driver = await start("driver", 0)
const outcome = new Promise<any>((resolve) => (driver.onmessage = (event) => resolve(event.data)))
// --typed writes `clear` to one shell again and again, as at a prompt.
driver.postMessage(flags.includes("--typed") ? { argv: ["dash"], times, typed: { line: "clear\n", answer: 11, gapMs: 50 } } : { argv, times })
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
