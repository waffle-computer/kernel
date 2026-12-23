/**
 * Giving kept instances back after some idle seconds: memory of the whole browser some seconds after a script with many
 * programs, and the time of `clear` at a prompt after a pause, with and without it, in turns.
 * Usage: bun resting.ts ENGINE OUT.jsonl [ROUNDS]
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, openLab } from "../combined/browsers.ts"
import { browserPss } from "../home/scoreboard/board/lib/memory.ts"

const [engine, out, rounds = "3"] = process.argv.slice(2) as [Engine, string, string?]
const MIB = 2 ** 20
/** Shorter than in the lab's default, so that a run ends soon. The time after it is for the engine's own collection. */
const REST_MS = 2000
const COLLECT_MS = 10_000
const KEPT = { slots: 12, pages: 480, grown: 32 }
const SIDES = { stay: { ...KEPT, restMs: 2 ** 30 }, rest: { ...KEPT, restMs: REST_MS } } as const
const SCRIPT = "for i in 1 2 3; do ls /usr/bin | sort -r | grep s | head -n 3 | sha256sum | cat; find /usr -name none; mkdir -p d; rm -r d; env | wc -l; which ls; done >/dev/null"

const settled = async (): Promise<number> => {
  const seen: number[] = []
  for (let i = 0; i < 5; i++) {
    seen.push(browserPss().bytes / MIB)
    await Bun.sleep(200)
  }
  return seen.sort((a, b) => a - b)[2]!
}
for (let round = 0; round < Number(rounds); round++) {
  const sides = Object.entries(SIDES)
  if (round % 2) sides.reverse()
  for (const [side, kept] of sides) {
    const lab = await openLab(engine)
    const load = loadavg()[0]
    await lab.call("boot", { host: { kept } })
    await lab.call("sh", "clear >/dev/null")
    const small = await settled()
    await lab.call("sh", SCRIPT)
    const full = await settled()
    await Bun.sleep(REST_MS + COLLECT_MS)
    const later = await settled()
    const counts = await lab.call("memories")
    // The first is after the script's programs, the others each after another `clear`.
    const clears = await lab.call<number[]>("prompts", "clear", 4, REST_MS + 500)
    const quick = await lab.call<number[]>("prompts", "clear", 12, 100)
    const row = { at: new Date().toISOString(), engine, version: lab.version, side, round, load, small, full, later, counts, clears, quick }
    appendFileSync(out, `${JSON.stringify(row)}\n`)
    console.log(engine, side, `small ${small.toFixed(0)} full ${full.toFixed(0)} later ${later.toFixed(0)} MiB; clear`, clears.map((ms) => ms.toFixed(1)).join(" "), "quick", quick.map((ms) => ms.toFixed(1)).join(" "), JSON.stringify(counts))
    await Promise.race([lab.close(), Bun.sleep(5000)])
  }
}
process.exit(0)
