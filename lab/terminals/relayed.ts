/**
 * Connections that leave through main's relay: its client in the page or in a Worker, its server as a process of this
 * machine, and another process that stands for the other computer. Nothing leaves the machine. Usage: relayed.ts ENGINE RELAY [MEGABYTES]
 */
import { type Engine, openLab } from "../combined/browsers.ts"
import { GUEST_NAMES } from "../combined/guest-names.ts"
import { ADDED_GUESTS } from "../combined/places.ts"
import { FAR_HOST, FAR_PORT } from "./far.ts"
import type { Held } from "./held.ts"
import { LOAD_PORT, MEGABYTE, startRelay } from "./relay.ts"

const [engine, relay, megabytes = "16"] = process.argv.slice(2) as [Engine, string, string?]
const WITHIN_MS = 20_000
/** Longer than a Worker may rest before the page ends it. */
const REST_MS = 12_000

let bad = 0
const lab = await openLab(engine, { entries: import.meta.dir })
const relayed = await startRelay(relay, [await lab.run(() => location.origin)], Number(megabytes))
async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now()
  const error = await Promise.race([work().then(() => undefined, (reason: unknown) => String(reason).slice(0, 700)), Bun.sleep(WITHIN_MS).then(() => "too slow")])
  if (error) bad++
  console.log(error ? "BAD " : "good", name, `${Math.round(performance.now() - started)} ms`, error ?? "")
}
const wanted = (got: unknown, right: unknown): void => {
  if (JSON.stringify(got) !== JSON.stringify(right)) throw new Error(`got ${JSON.stringify(got)}, wanted ${JSON.stringify(right)}`)
}
try {
  await lab.call("boot", { workers: 3, warm: 3, guests: GUEST_NAMES.concat(ADDED_GUESTS) })
  const [endpoint, token] = [relayed.endpoint, relayed.token]
  // The Worker first, while it is sure to be there. From then on it stays, because it holds something.
  for (const where of ["worker", "page"] as const) {
    const held: Held = { endpoint, token, worker: where === "page" ? undefined : 1 }
    await check(`connections through the relay, held by the ${where}`, async () => wanted(await lab.call("through", held, ["check", FAR_HOST, String(FAR_PORT)]), "outside: right\r\n"))
    await check(`${megabytes} MB, held by the ${where}`, async () => {
      const found = await lab.call<string>("through", held, ["get", FAR_HOST, String(LOAD_PORT)])
      if (!found.startsWith(`${Number(megabytes) * MEGABYTE} bytes`)) throw new Error(found)
      console.log(`     ${found.trim()}; ${(await lab.call<string>("through", held, ["trips", FAR_HOST, String(FAR_PORT), "200"])).trim()}`.replaceAll("\r\n", "; "))
    })
  }
  await Bun.sleep(REST_MS)
  // With one connection only: the relay allows 30 a minute, and the checks above made most of them.
  await check("a Worker that holds connections stays when it runs nothing", async () => {
    const found = await lab.call<string>("through", { endpoint, token, worker: 1 }, ["trips", FAR_HOST, String(FAR_PORT), "1"])
    if (!found.startsWith("1 trips")) throw new Error(found)
  })
  await check("the Worker that holds a connection ends", async () => wanted(await lab.call("lose", { endpoint, token, worker: 1 }, ["until", FAR_HOST, String(FAR_PORT)]), "-1 Connection reset by peer\r\n"))
  await check("the relay ends", async () => {
    const lost = lab.call("until", { endpoint, token }, ["until", FAR_HOST, String(FAR_PORT)])
    await lab.call("isOpen")
    relayed.stop()
    wanted(await lost, "-1 Connection reset by peer\r\n")
    wanted(await lab.call("through", { endpoint, token }, ["none", FAR_HOST, String(FAR_PORT)]), "outside: right\r\n")
  })
  wanted(await lab.call("audits"), [])
} catch (error) {
  bad++
  console.log("FAILED", String(error).slice(0, 1500))
} finally {
  relayed.stop()
  await lab.close()
}
process.exit(bad)
