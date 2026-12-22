/**
 * Programs that compute in several Workers while others start and wait, for a given time. WebKit for Linux can stop
 * for good here. Usage: bun soak.ts ENGINE SECONDS WAY...
 */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "webkit", seconds = "30", ...wanted] = process.argv.slice(2) as [Engine, string?, ...string[]]
const WAYS: Readonly<Record<string, object>> = {
  one: { host: { spread: "none" } },
  busy: { workers: 5, warm: 5, host: { spread: "busy" } },
  stages: { workers: 5, warm: 5, host: { spread: "stages" } },
  park: { workers: 24, warm: 8, wait: "park", host: { spread: "stages" } },
}
/** Four shell loops with a pipeline and short commands beside them, each time in a new shell. */
const SCRIPT = `for j in 1 2 3 4; do (i=0; while [ $i -lt 40000 ]; do i=$((i+1)); done; echo $i) & done
i=0; while [ $i -lt 10 ]; do echo hello | cat | cat | wc -c; clear >/dev/null; i=$((i+1)); done; wait`
const RIGHT = "40000\n40000\n40000\n40000\n" + "6\n".repeat(10)
const HANG_MS = 15_000
let bad = 0
for (const way of wanted.length > 0 ? wanted : ["busy", "stages"]) {
  const lab = await openLab(engine)
  await lab.call("boot", WAYS[way])
  const end = performance.now() + Number(seconds) * 1000
  const ms: number[] = []
  let failed = ""
  while (performance.now() < end && !failed) {
    const run = lab.call<{ out: string; ms: number; err: string }>("sh", SCRIPT)
    const got = await Promise.race([run, Bun.sleep(HANG_MS)])
    if (!got) failed = `HANG after ${ms.length} rounds: ${JSON.stringify(await Promise.race([lab.call("pageAudit"), Bun.sleep(1000)]).catch(String))}`
    else if (got.out.split("\n").toSorted().join() !== RIGHT.split("\n").toSorted().join()) failed = `WRONG ${JSON.stringify(got).slice(0, 500)}`
    else ms.push(got.ms)
  }
  if (failed) bad++
  ms.sort((a, b) => a - b)
  console.log(engine, lab.version, way, `${ms.length} rounds, median ${ms[ms.length >> 1]?.toFixed(0)} ms, worst ${ms.at(-1)?.toFixed(0)} ms`, failed || "ok")
  await Promise.race([lab.close(), Bun.sleep(5000)])
}
process.exit(bad)
