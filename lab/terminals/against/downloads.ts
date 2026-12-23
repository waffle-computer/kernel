/**
 * Connections that leave through the same relay, for the prototype and for main in turns. Usage: downloads.ts ENGINE ROUNDS RELAY [MEGABYTES]
 */
import { loadavg } from "node:os"
import { type Engine, openLab } from "../../combined/browsers.ts"
import { GUEST_NAMES } from "../../combined/guest-names.ts"
import { ADDED_GUESTS } from "../../combined/places.ts"
import { FAR_HOST, FAR_PORT } from "../far.ts"
import { LOAD_PORT, MEGABYTE, startRelay } from "../relay.ts"
import { openMain } from "./main.ts"

const [engine, rounds, relay, megabytes = "16"] = process.argv.slice(2) as [Engine, string, string, string?]
const TRIPS = 300
/** A relay takes 30 new connections a minute from the same user, and a round makes six. */
const ROUNDS_PER_RELAY = 4
const lab = await openLab(engine, { entries: `${import.meta.dir}/..` })
const main = await openMain(engine)
const origins = [await lab.run(() => location.origin), await main.run(() => location.origin)]
const relays = await Promise.all(Array.from({ length: Math.ceil((Number(rounds) + 1) / ROUNDS_PER_RELAY) }, () => startRelay(relay, origins, Number(megabytes))))
const SIDES = [
  { name: "page holds", call: lab.call, worker: undefined },
  { name: "Worker holds", call: lab.call, worker: 1 },
  { name: "main", call: main.call, worker: undefined },
]
const all = new Map(SIDES.map(({ name }) => [name, { "MB/s": [] as number[], "open ms": [] as number[], "round trip us": [] as number[] }]))
const at = (sorted: readonly number[], part: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]!
let bad = 0
try {
  await lab.call("boot", { workers: 3, warm: 3, guests: GUEST_NAMES.concat(ADDED_GUESTS) })
  await main.call("boot")
  const loads: number[] = []
  // The first round only warms up.
  for (let round = 0; round <= Number(rounds); round++) {
    loads.push(loadavg()[0]!)
    const { endpoint, token } = relays[round % relays.length]!
    for (let i = 0; i < SIDES.length; i++) {
      const { name, call, worker } = SIDES[(i + round) % SIDES.length]!
      const held = { endpoint, token, worker }
      const got = await call<string>("through", held, ["get", FAR_HOST, String(LOAD_PORT)])
      const trips = await call<string>("through", held, ["trips", FAR_HOST, String(FAR_PORT), String(TRIPS)])
      const [, bytes, ms, open] = /^(\d+) bytes in ([\d.]+) ms, open in ([\d.]+) ms/.exec(got) ?? []
      const us = /, ([\d.]+) us each/.exec(trips)?.[1]
      if (Number(bytes) !== Number(megabytes) * MEGABYTE || !us) throw new Error(`${name}: ${got} ${trips}`)
      if (round === 0) continue
      const samples = all.get(name)!
      samples["MB/s"].push(Number(megabytes) / (Number(ms) / 1000))
      samples["open ms"].push(Number(open))
      samples["round trip us"].push(Number(us))
    }
  }
  console.log(JSON.stringify({ engine, version: lab.version, rounds, load: loads, samples: Object.fromEntries(all) }))
  console.log(`\n${engine} ${lab.version}, median (95 of 100 below), load ${Math.min(...loads).toFixed(1)} to ${Math.max(...loads).toFixed(1)}\n| | ${Array.from(all.keys()).join(" | ")} |\n|---|${"---:|".repeat(all.size)}`)
  for (const what of ["MB/s", "open ms", "round trip us"] as const)
    console.log(`| ${what} | ${Array.from(all.values(), (samples) => samples[what].toSorted((a, b) => a - b)).map((sorted) => `${at(sorted, 0.5).toFixed(2)} (${at(sorted, 0.95).toFixed(2)})`).join(" | ")} |`)
} catch (error) {
  bad = 1
  console.log("FAILED", String(error).slice(0, 1500))
}
for (const { stop } of relays) stop()
await Promise.race([Promise.all([lab.close(), main.close()]), Bun.sleep(5000)])
process.exit(bad)
