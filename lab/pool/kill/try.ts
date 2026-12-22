// The kill test under Bun: bun kill/try.ts [home|away|stay] [given] [condemn] [rest ms] [seconds]
import { ForkPlacement } from "../guest/worker-host.ts"
import { Kernel } from "../kernel/kernel.ts"
import { KERNEL_BYTES, PAGE_OWNER, W, WORKER_BASE } from "../kernel/layout.ts"
import type { Outcome } from "../shell/driver.ts"
import type { Target } from "../shell/killer.ts"
import { localPrograms, startLocal } from "../shell/local.ts"
import { Idle } from "../shell/worker.ts"
import { Phase, PHASE } from "./accounting-worker.ts"
import { killScenario } from "./scenario.ts"

const [placement = "home", memory = "own", condemn = "1", restMs = "60", seconds = "8"] = process.argv.slice(2)
const WORKERS = 12
const HUNG_MS = 10_000
const programs = await localPrograms(memory === "given")
const shared = new SharedArrayBuffer(KERNEL_BYTES)
const setup = { shared, programs, files: {}, idle: Idle.Block, options: { fork: placement as ForkPlacement, reuse: true, spins: 2000, trace: false, napMs: Number(process.env.NAP ?? 0), sleepersOnly: !!process.env.SLEEPERS } }
const start = async (worker: number): Promise<Target> => {
  const made = await startLocal({ ...setup, role: "pool", worker }, process.env.PLAIN ? undefined : new URL("./accounting-worker.ts", import.meta.url))
  const closed = new Promise<void>((resolve) => made.addEventListener("close", () => resolve()))
  return { terminate: () => made.terminate(), gone: () => closed }
}
const live = new Map(await Promise.all(Array.from({ length: WORKERS }, async (_, i) => [i + 1, await start(i + 1)] as const)))
const driver = await startLocal({ ...setup, role: "driver", worker: 0 })
const shell = (script: string, times = 1) =>
  new Promise<Outcome>((resolve, reject) => {
    const hung = setTimeout(() => {
      const kernel = new Kernel(shared, PAGE_OWNER)
      const phase = (worker: number) => Phase[Atomics.load(kernel.words, WORKER_BASE + worker * W.WORDS + PHASE)]
      console.log(kernel.describe().concat(Array.from({ length: WORKERS }, (_, i) => `worker ${i + 1}: ${phase(i + 1)}`)).join("\n"))
      reject(new Error(`hung: ${script}`))
    }, HUNG_MS)
    driver.onmessage = ({ data }) => {
      clearTimeout(hung)
      if (data.failed) reject(new Error(data.failed))
      else resolve(data)
    }
    driver.postMessage({ argv: ["dash", "-c", script], times })
  })
const result = await killScenario({ shared, live, start, shell, condemn: Number(condemn), restMs: Number(restMs), seconds: Number(seconds) })
console.log(JSON.stringify({ placement, memory, condemn, ...result }))
process.exit(result.failures.length ? 1 : 0)
