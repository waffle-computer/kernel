/**
 * Workers and memory for idle shells and for a script that keeps many programs busy, and the size of the code.
 * The memory is the proportional share (PSS) of all processes of the browser, less that of the same browser with an
 * empty page. Usage: bun costs.ts ENGINE [WAY...]
 */
import { gzipSync } from "node:zlib"
import { browserPss, PssPoller } from "../home/scoreboard/board/lib/memory.ts"
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium", ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
const WAYS: Readonly<Record<string, object>> = {
  one: { host: { spread: "none" }, volume: "costs" },
  busy: { workers: 5, host: { spread: "busy" }, volume: "costs" },
  park: { workers: 40, warm: 3, wait: "park", host: { spread: "none" }, volume: "costs" },
}
/** Twenty files, each through its own short pipeline, four at a time, as `make -j4` would. */
const BUILD = `mkdir -p src out; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do seq $i 20000 >src/$i; done
for i in 1 5 9 13 17; do for j in 0 1 2 3; do n=$((i+j)); (cat src/$n | sort -r >/dev/null; sort -r src/$n | head -n 1000 | sha256sum >out/$n) & done; wait; done; cat out/* | wc -l; rm -r src out`
const MIB = 2 ** 20
async function settled(): Promise<number> {
  const seen: number[] = []
  for (let i = 0; i < 5; i++) {
    await Bun.sleep(500)
    seen.push(browserPss().bytes / MIB)
  }
  return seen.toSorted((a, b) => a - b)[2]!
}
let bad = 0
for (const way of wanted.length > 0 ? wanted : Object.keys(WAYS)) {
  const lab = await openLab(engine)
  try {
    const empty = await settled()
    await lab.call("boot", WAYS[way])
    await lab.call("sh", "echo hi")
    const booted = await settled()
    await lab.call("idleShells", 1)
    const one = await settled()
    const oneWorkers = await lab.call("workers")
    await lab.call("idleShells", 9)
    const ten = await settled()
    const tenWorkers = await lab.call("workers")
    const poller = new PssPoller(200)
    let got = { out: "", ms: 0 }
    for (let i = 0; i < 5; i++) got = await lab.call("sh", BUILD)
    const peak = poller.stop()
    if (got.out !== "20\n") bad++
    const row = { engine, version: lab.version, way, emptyMiB: empty, bootedMiB: booted - empty, oneShellMiB: one - empty, oneShellWorkers: oneWorkers, tenShellsMiB: ten - empty, tenShellsWorkers: tenWorkers, buildPeakMiB: peak.peakBytes / MIB - empty, buildWorkers: await lab.call("workers"), buildMs: got.ms, buildRight: got.out === "20\n", polls: peak.polls }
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
