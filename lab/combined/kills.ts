/**
 * Workers that are ended at random moments. Usage: bun kills.ts ENGINE SECONDS WAY...
 * Then the disk Worker is ended while programs ask for a sync.
 */
import { type Engine, openLab } from "./browsers.ts"
import type { SlotCounts } from "./slots.ts"

const [engine = "chromium", seconds = "20", ...wanted] = process.argv.slice(2) as [Engine, string?, ...string[]]
/** Stores of the calls in `core/` within which a Worker stops before it is ended, with `LAB_FIVE=ts-checked`. */
const INSIDE = Number(process.env.LAB_INSIDE ?? 0)
const WAYS: Readonly<Record<string, object>> = {
  busy: { workers: 5, warm: 5, volume: "kills1", host: { spread: "busy" } },
  /** The page adds Workers while others are ended. */
  usual: { workers: 5, restMs: 100, volume: "kills4" },
  stages: { workers: 5, warm: 5, volume: "kills2", host: { spread: "stages" } },
  checked: { workers: 5, warm: 5, volume: "kills2", host: { spread: "stages", checked: true } },
  park: { workers: 24, warm: 8, wait: "park", volume: "kills3", host: { spread: "stages" } },
}
/** What the shell prints once the disk is lost, and how long it may take on a busy machine. */
const REFUSED = "refused\nopen: I/O error\nmore\nstatus 0"
const LATE_MS = 10_000
let bad = 0
interface Storm { readonly failures: readonly string[] }
for (const way of wanted.length > 0 ? wanted : ["stages"]) {
  const lab = await openLab(engine)
  const limit = Bun.sleep(Number(seconds) * 1000 + 40_000).then(async () => {
    throw new Error(`HANG ${await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)]).catch(String)} ${await Promise.race([lab.call("describe"), Bun.sleep(1000)]).catch(String)}`)
  })
  try {
    await lab.call("boot", WAYS[way])
    for (const mark of [1, 0.3]) {
      const result = await Promise.race([lab.call<Storm>("storm", { seconds: Number(seconds) / 2, mark, restMs: 40, side: 2, inside: INSIDE }), limit])
      bad += result.failures.length
      console.log(engine, lab.version, way, `marked ${mark}`, JSON.stringify(result))
    }
    if (way === "checked") {
      const left = await Promise.race([lab.call<SlotCounts>("leftovers"), limit])
      bad += left.wrong.length + (left.checked === 0 ? 1 : 0)
      console.log(engine, way, "leftovers:", JSON.stringify(left))
    }
    // Whoever waits for the disk when its Worker goes must be told, and so must whoever creates a file later. The shell goes on.
    await lab.call("begin", "i=0; while files record r$i 1 >/dev/null; do i=$((i+1)); done; echo refused; files record later 1; echo more | cat")
    await Bun.sleep(300)
    const lost = await Promise.race([lab.call("killDisk").then(() => "told"), Bun.sleep(5000)])
    const told = performance.now()
    let text = ""
    for (; !text.includes(REFUSED) && performance.now() - told < LATE_MS; await Bun.sleep(20)) text = await lab.call<string>("printed")
    const right = lost === "told" && text.includes(REFUSED)
    if (!right) bad++
    console.log(engine, way, "disk Worker ended:", right ? `right after ${(performance.now() - told).toFixed(0)} ms` : `WRONG ${lost} ${JSON.stringify(text)} ${await lab.call("whereabouts")}`)
  } catch (error) {
    bad++
    console.log(engine, way, "FAILED", String(error).slice(0, 2000))
  }
  await Promise.race([lab.close(), Bun.sleep(5000)])
}
process.exit(bad)
