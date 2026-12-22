/** What it costs in main when the page watches files: two pages take turns. Usage: main-watched.ts ENGINE ROUNDS */
import { loadavg } from "node:os"
import type { Engine } from "../../combined/browsers.ts"
import { type MainLab, openMain } from "./main.ts"

const [engine, rounds] = process.argv.slice(2) as [Engine, string]
const FILES = 200
const TURNS = 20
const LOOP = `i=0; while [ $i -lt ${TURNS} ]; do clear >/dev/null; i=$((i+1)); done`
const at = (sorted: readonly number[], part: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]!

async function took(lab: MainLab, script: string): Promise<number> {
  const started = performance.now()
  await lab.call<string>("script", script)
  return performance.now() - started
}
const sides = await Promise.all(["nobody", "page"].map(async (name) => {
  const lab = await openMain(engine)
  await lab.call("boot")
  await lab.call("script", `mkdir /tmp/many; for i in $(seq ${FILES}); do echo hello >/tmp/many/$i; done`)
  if (name === "page") await lab.call("watch", "/tmp")
  return { name, lab, samples: { [`clear (${TURNS} in a loop, each)`]: [] as number[], [`cp -r of ${FILES} files`]: [] as number[] } }
}))
const loads: number[] = []
for (let round = 0; round <= Number(rounds); round++) {
  loads.push(loadavg()[0]!)
  for (let i = 0; i < sides.length; i++) {
    const { lab, samples } = sides[(i + round) % sides.length]!
    const clear = await took(lab, LOOP) / TURNS
    const copy = await took(lab, "cp -r /tmp/many /tmp/copy")
    const left = await lab.call<string>("script", "cat /tmp/copy/* | wc -c; rm -r /tmp/copy")
    if (left.trim() !== String(FILES * 6)) throw new Error(`cp left ${left}`)
    // The first round only warms up.
    if (round > 0) Object.values(samples).forEach((all, which) => all.push([clear, copy][which]!))
  }
}
console.log(JSON.stringify({ engine, version: sides[0]!.lab.version, rounds, loads, samples: Object.fromEntries(sides.map(({ name, samples }) => [name, samples])) }))
for (const { name, samples } of sides)
  console.log(`main, ${engine}, ${name}: ${Object.entries(samples).map(([what, all]) => [what, all.toSorted((a, b) => a - b)] as const).map(([what, sorted]) => `${what} ${at(sorted, 0.5).toFixed(2)} (${at(sorted, 0.95).toFixed(2)}) ms`).join(", ")}, load ${Math.min(...loads).toFixed(1)} to ${Math.max(...loads).toFixed(1)}`)
await Promise.race([Promise.all(sides.map(({ lab }) => lab.close())), Bun.sleep(5000)])
process.exit(0)
