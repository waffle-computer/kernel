/**
 * How many instructions of the processor one call takes, which hardly depends on what else the machine does.
 * Usage: bun count.ts ENGINE OUT.jsonl SECONDS NAME=DIRECTORY... on the PC's fast cores. `table.ts` makes the table.
 *
 * `perf` counts everything that a side's browser does while a program makes a number of calls, and again three times as many.
 * What the second one takes more is the calls' own.
 */
import { appendFileSync, readdirSync, readFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, type Lab, openLab } from "../../combined/browsers.ts"
import type { Result } from "../../combined/driver.ts"

const [engine, out, seconds, ...named] = process.argv.slice(2) as [Engine, string, string, ...string[]]
interface Side { readonly name: string; readonly commit: string; readonly lab: Lab; readonly pids: readonly number[] }

const CASES = ["stat", "stat-many", "open-close", "open-many"] as const
const FEW = 20_000
const MANY = 3 * FEW
const WARM = 100_000
const COUNTERS = { instructions: "cpu_core/instructions/u", cycles: "cpu_core/cycles/u" } as const
/** `perf` says nothing when it has begun. */
const ATTACH_MS = 60
const boot = JSON.parse(process.env.LATE_BOOT ?? "{}") as { host?: object }
if (engine === "webkit") Object.assign(process.env, { __EGL_VENDOR_LIBRARY_FILENAMES: "/usr/share/glvnd/egl_vendor.d/50_mesa.json", LIBGL_ALWAYS_SOFTWARE: "1" })
const note = (sample: object): void => appendFileSync(out, `${JSON.stringify({ engine, load: loadavg()[0], ...sample })}\n`)

/** All processes that this one has started, and those that they have. */
function descendants(): number[] {
  const parents = new Map<number, number>()
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "latin1")
      parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
    } catch {
      // It has just ended.
    }
  }
  const isOurs = (pid: number): boolean => {
    for (let at = parents.get(pid); at; at = parents.get(at)) if (at === process.pid) return true
    return false
  }
  return Array.from(parents.keys()).filter(isOurs)
}
async function core({ name, lab }: Side, which: string, count: number): Promise<void> {
  const { out: text, status } = await lab.call<Result>("sh", `core cost ${count} 1 ${which}`)
  if (status !== 0 || !text.endsWith("0 wrong\n")) throw new Error(`${name}: ${text}`)
}
/** What the side's processes do during `work`, by counter. */
async function counted({ pids }: Side, work: () => Promise<void>): Promise<number[]> {
  const perf = Bun.spawn(["perf", "stat", "-x,", "-e", Object.values(COUNTERS).join(","), "-p", pids.join(",")], { stderr: "pipe", stdout: "ignore" })
  await Bun.sleep(ATTACH_MS)
  await work()
  perf.kill("SIGINT")
  const lines = (await new Response(perf.stderr).text()).trim().split("\n")
  await perf.exited
  const counts = Object.values(COUNTERS).map((counter) => Number(lines.find((line) => line.includes(counter))?.split(",")[0]))
  if (counts.some((count) => !(count > 0))) throw new Error(`perf: ${lines.join(" ")}`)
  return counts
}

const sides: Side[] = []
let bad = 0
try {
  for (const argument of named) {
    const [name, directory] = argument.split("=") as [string, string]
    const before = new Set(descendants())
    const lab = await openLab(engine, { dist: `${directory}/dist`, programs: `${directory}/programs`, own: { page: "", guests: ["core.wasm"] } })
    await lab.call("boot", { ...boot, host: { spread: "none", ...boot.host } })
    const side = { name, lab, commit: (await Bun.file(`${directory}/commit.txt`).text()).trim(), pids: descendants().filter((pid) => !before.has(pid)) }
    for (const which of CASES) await core(side, which, WARM)
    sides.push(side)
  }
  const end = performance.now() + Number(seconds) * 1000
  for (let round = 0; performance.now() < end || round < 2; round++) {
    for (const which of CASES) {
      for (const side of round % 2 ? sides : sides.toReversed()) {
        const few = await counted(side, () => core(side, which, FEW))
        const many = await counted(side, () => core(side, which, MANY))
        for (const [i, part] of Object.keys(COUNTERS).entries()) note({ part, side: side.name, case: which, value: (many[i]! - few[i]!) / (MANY - FEW) })
      }
    }
  }
  note({ versions: sides.map(({ name, commit, lab }) => [name, commit, lab.version]), boot, at: new Date().toISOString() })
} catch (error) {
  bad = 1
  console.log(engine, "FAILED", String(error).slice(0, 3000))
}
await Promise.race([Promise.all(sides.map(({ lab }) => lab.close())), Bun.sleep(5000)])
process.exit(bad)
