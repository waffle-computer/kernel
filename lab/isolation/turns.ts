/**
 * What shorter turns cost and bring, in one engine: a key beside a program that never waits, and two such programs that
 * share a Worker against the same two one after the other. The settings take turns. Usage: bun turns.ts ENGINE [ROUNDS]
 */
import { type Engine, openLab } from "../combined/browsers.ts"
import { load } from "../home/browsers.ts"
import { spin } from "./hog-programs.ts"
import { summary, typing, Way } from "./keys.ts"

const [engine = "chromium", rounds = "3"] = process.argv.slice(2) as [Engine, string?]
/** How long a program may go on, and how long once another Worker has woken one that waits. */
const SETTINGS = {
  "4 and 0.5 ms, as today": {},
  "2 and 0.5 ms": { sliceMs: 2 },
  "1 and 0.5 ms": { sliceMs: 1 },
  "4 and 0 ms": { wakeSliceMs: 0 },
  "0.5 and 0 ms": { sliceMs: 0.5, wakeSliceMs: 0 },
  "4 and 0.5 ms again": {},
}
const WORK_MS = 250
const FIRST_GUESS = 50_000_000
const HOG_MS = 2500
const REST_MS = 100

const lab = await openLab(engine)
const put = (path: string, program: Uint8Array): Promise<unknown> => lab.run(`globalThis.lab("put", "${path}", Uint8Array.from(atob("${Buffer.from(program).toString("base64")}"), (c) => c.charCodeAt(0)), 0o755)` as never)
async function sh(script: string): Promise<number> {
  const { status, err, ms } = await lab.call<{ status: number; err: string; ms: number }>("sh", script)
  if (status !== 0) throw new Error(err)
  return ms
}
async function perMs(): Promise<number> {
  await lab.call("boot", { host: { spread: "none" } })
  await put("/work/s", spin(FIRST_GUESS))
  await sh("/work/s")
  return FIRST_GUESS / (await sh("/work/s"))
}

console.log(`${engine} ${lab.version}, load ${load()}`)
const speed = await perMs()
const taken = new Map(Object.keys(SETTINGS).map((name) => [name, { keys: [] as number[], slower: [] as number[] }]))
for (let round = 0; round < Number(rounds); round++) for (const [name, options] of Object.entries(SETTINGS)) {
  await lab.call("boot", { host: { spread: "none", ...options } })
  await put("/work/s", spin(Math.round(speed * WORK_MS)))
  await put("/work/h", spin(Math.min(2 ** 31 - 1, Math.round(speed * HOG_MS))))
  await sh("/work/s")
  const alone = await sh("/work/s; /work/s")
  const together = await sh("/work/s & /work/s & wait")
  const { keys: times, slower } = taken.get(name)!
  slower.push(together / alone)
  await lab.call("echoStart")
  await lab.call("hogStart", "/work/h")
  await Bun.sleep(REST_MS)
  times.push(...(await lab.run(typing(Way.TABLES) as never) as number[]))
}
for (const [name, { keys: times, slower }] of taken) console.log(`${engine} | ${name} | ${summary(times)} | two at once take ${((slower.toSorted((a, b) => a - b)[slower.length >> 1]! - 1) * 100).toFixed(1)} % longer`)
console.log(`load ${load()}`)
await lab.close()
process.exit(0)
