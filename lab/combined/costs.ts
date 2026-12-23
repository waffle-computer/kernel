/**
 * Workers and memory for idle shells and for a script that keeps many programs busy, and the size of the code.
 * The memory is the proportional share (PSS) of all processes of the browser, less that of the same browser with an
 * empty page. Usage: bun costs.ts ENGINE [WAY...]
 */
import { gzipSync } from "node:zlib"
import { browserPss, PssPoller } from "../home/scoreboard/board/lib/memory.ts"
import { type Engine, openLab } from "./browsers.ts"
import { BUILD } from "./costs-script.ts"

const [engine = "chromium", ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
const WAYS: Readonly<Record<string, object>> = {
  one: { host: { spread: "none" }, volume: "costs" },
  busy: { workers: 5, host: { spread: "busy" }, volume: "costs" },
  park: { workers: 40, warm: 3, wait: "park", host: { spread: "none" }, volume: "costs" },
}
const MIB = 2 ** 20
async function settled(): Promise<number> {
  const seen: number[] = []
  for (let i = 0; i < 5; i++) {
    await Bun.sleep(500)
    seen.push(browserPss().bytes / MIB)
  }
  return seen.toSorted((a, b) => a - b)[2]!
}
const STEP_LIMIT_MS = 20_000
let bad = 0
for (const way of wanted.length > 0 ? wanted : Object.keys(WAYS)) {
  const lab = await openLab(engine)
  const step = async <T>(op: string, ...args: unknown[]): Promise<T> => {
    const late = Bun.sleep(STEP_LIMIT_MS).then(async () => {
      throw new Error(`${op} HANGS ${await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)])}`)
    })
    const work = lab.call<T>(op, ...args)
    late.catch(() => {})
    work.catch(() => {})
    return Promise.race([work, late])
  }
  try {
    const empty = await settled()
    await step("boot", WAYS[way])
    await step("sh", "echo hi")
    const booted = await settled()
    await step("idleShells", 1)
    const one = await settled()
    const oneWorkers = await step("workers")
    await step("idleShells", 9)
    const ten = await settled()
    const tenWorkers = await step("workers")
    const poller = new PssPoller(200)
    let got = { out: "", ms: 0 }
    for (let i = 0; i < 5; i++) got = await step("sh", BUILD)
    const peak = poller.stop()
    if (got.out !== "20\n") bad++
    const row = { engine, version: lab.version, way, emptyMiB: empty, bootedMiB: booted - empty, oneShellMiB: one - empty, oneShellWorkers: oneWorkers, tenShellsMiB: ten - empty, tenShellsWorkers: tenWorkers, buildPeakMiB: peak.peakBytes / MIB - empty, buildWorkers: await step("workers"), buildMs: got.ms, buildRight: got.out === "20\n", polls: peak.polls }
    console.log(JSON.stringify(row, (_, value) => (typeof value === "number" ? Math.round(value * 10) / 10 : value)))
  } catch (error) {
    bad++
    console.log(engine, way, "FAILED", String(error).slice(0, 1000))
  }
  await Promise.race([lab.close(), Bun.sleep(5000)])
}
for (const name of ["worker.ts", "disk-worker.ts", "page.ts"]) {
  const built = await Bun.build({ entrypoints: [`${import.meta.dir}/${name}`], target: "browser", format: "esm", minify: true })
  const bytes = new Uint8Array(await built.outputs[0]!.arrayBuffer())
  console.log("code", name, bytes.length, "gzip", gzipSync(bytes, { level: 9 }).length)
}
process.exit(bad)
