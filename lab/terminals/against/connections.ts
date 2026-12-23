/**
 * How much memory open connections take. Each count gets a fresh browser, because memory that was used once stays, also after a reload.
 * Usage: connections.ts ENGINE ROUNDS prototype|main COUNTxBYTES...
 */
import { readdirSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { buildInto, type Engine, openLab } from "../../combined/browsers.ts"
import { GUEST_NAMES } from "../../combined/guest-names.ts"
import { WORD_BYTES } from "../../combined/kernel/layout.ts"
import { kernelLayout } from "../../combined/kernel/memory.ts"
import { ADDED_GUESTS, SCRATCH } from "../../combined/places.ts"
import { openMain } from "./main.ts"

const [engine, rounds, which, ...wanted] = process.argv.slice(2) as [Engine, string, "prototype" | "main", ...string[]]
const SETTLE_MS = 1500
const MB = 1e6
/** This run's processes: this one and all below it. */
function below(): number[] {
  const parents = new Map<number, number>()
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8")
      parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
    } catch {
      // It has just ended.
    }
  }
  const mine = [process.pid]
  for (const pid of mine) for (const [child, parent] of parents) if (parent === pid) mine.push(child)
  return mine
}
/** The shared memory of the prototype, by its size: how much of it the system has given out. */
function touched(bytes: number): number {
  let most = 0
  for (const pid of below()) {
    try {
      for (const area of readFileSync(`/proc/${pid}/smaps`, "utf8").split(/^(?=[0-9a-f]+-[0-9a-f]+ )/m))
        if (Number(/^Size:\s+(\d+)/m.exec(area)?.[1]) * 1024 === bytes) most = Math.max(most, Number(/^Rss:\s+(\d+)/m.exec(area)![1]) * 1024)
    } catch {
      // It has just ended, or belongs to somebody else.
    }
  }
  return most
}
/**
 * What the browser has for itself. Its program files are left out: the kernel divides them among all browsers of the
 * machine, so their share jumps by tens of megabytes when somebody starts or stops another one.
 */
function own(): number {
  let kilobytes = 0
  for (const pid of below()) {
    try {
      if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "bun") continue
      for (const [, amount] of readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").matchAll(/^(?:Pss_Anon|Pss_Shmem|SwapPss):\s+(\d+)/gm)) kilobytes += Number(amount)
    } catch {
      // It has just ended.
    }
  }
  return kilobytes * 1024
}
const middle = (values: readonly number[]): number => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!
async function settled(): Promise<number> {
  await Bun.sleep(SETTLE_MS)
  const all: number[] = []
  for (let i = 0; i < 5; i++) {
    all.push(own())
    await Bun.sleep(100)
  }
  return middle(all)
}
const found = new Map(wanted.map((plan) => [plan, { page: [] as number[], shared: [] as number[], said: "" }]))
await mkdir(SCRATCH, { recursive: true })
const dist = await mkdtemp(`${SCRATCH}/wd-`)
if (which === "prototype") await buildInto(dist, undefined, `${import.meta.dir}/..`)
let version = ""
async function measure(plan: string): Promise<void> {
  const [count, bytes] = plan.split("x").map(Number) as [number, number]
  const lab = await (which === "main" ? openMain(engine) : openLab(engine, { dist }))
  ;({ version } = lab)
  await lab.call("boot", ...(which === "main" ? [] : [{ workers: 2, warm: 2, guests: GUEST_NAMES.concat(ADDED_GUESTS) }]))
  const memory = which === "main" ? 0 : await lab.call<number>("sharedBytes")
  await lab.call("hold", 1, 100)
  const before = { page: await settled(), shared: touched(memory) }
  const said = count === 0 ? "nothing" : await lab.call<string>("hold", count, bytes)
  const samples = found.get(plan)!
  samples.page.push((await settled()) - before.page)
  samples.shared.push(touched(memory) - before.shared)
  samples.said = said
  await Promise.race([lab.close(), Bun.sleep(5000)])
}
let bad = 0
try {
  for (let round = 0; round < Number(rounds); round++) for (let i = 0; i < wanted.length; i++) await measure(wanted[(i + round) % wanted.length]!)
} catch (error) {
  bad = 1
  console.log("FAILED", String(error).slice(0, 1500))
}
await rm(dist, { recursive: true })
console.log(JSON.stringify({ engine, which, version, rounds, load: loadavg()[0], kernelBytes: kernelLayout().base * WORD_BYTES, samples: Object.fromEntries(found) }))
for (const [plan, { page, shared, said }] of found) if (page.length > 0) console.log(`${engine} ${which} ${plan}: page +${(middle(page) / MB).toFixed(1)} MB (${(Math.min(...page) / MB).toFixed(1)} to ${(Math.max(...page) / MB).toFixed(1)}), shared tables +${(middle(shared) / MB).toFixed(2)} MB, ${said}`)
process.exit(bad)
