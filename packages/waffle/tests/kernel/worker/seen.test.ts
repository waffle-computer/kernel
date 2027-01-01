/** A Worker leaves everything alone that others use until the page has seen that it lives. The scripts are the real ones. */
import { afterEach, expect, test } from "bun:test"
import { makeBell, makeLane } from "../../../kernel/lane/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { HOME, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import { TABLES_VERSION } from "../../../kernel/tables-version.ts"
import { tellClock } from "../../../kernel/worker/page-clock.ts"
import type { GoAhead } from "../../../kernel/worker/start/seen.ts"
import { memoryFor } from "../page/api/memory.ts"
import { LOADED } from "./unseen-worker.ts"

const at = kernelLayout({ pages: 256, processes: 64 })
const BIRTH = 1
/** Long enough for one that doesn't wait. */
const QUIET_MS = 50
let worker: Worker | undefined
afterEach(() => worker?.terminate())

const inTables = (setup: object): unknown => ({ setup, lanes: { spare: 0, adapters: [] } })
const inLane = (setup: object): unknown => ({
  ...setup,
  lane: makeLane(makeBell()),
  port: new MessageChannel().port2,
})
test.each([
  ["runs programs", "worker/worker.ts", inTables],
  ["answers lanes", "lane/worker.ts", inTables],
  ["runs one program", "lane/runner.ts", inLane],
  ["has the disk", "page/disk-worker.ts", (setup: object) => setup],
] as const)(
  "the Worker that %s waits for the page's look at its lock, and stops when that is free",
  async (_, path, ask) => {
    const { memory, core } = memoryFor(at)
    new Int32Array(memory)[WORKER_BASE + HOME * W.WORDS + W.Birth] = BIRTH
    const before = new Uint8Array(memory).slice()
    const isUntouched = (): boolean => Buffer.compare(before, new Uint8Array(memory)) === 0
    const made = new Worker(new URL("unseen-worker.ts", import.meta.url))
    worker = made
    tellClock(made)
    const next = (): Promise<unknown> =>
      new Promise((resolve, reject) => {
        made.onmessage = ({ data }) => resolve(data)
        made.onerror = ({ message }) => reject(new Error(message))
      })
    const loaded = next()
    made.postMessage(new URL(`../../../kernel/${path}`, import.meta.url).href)
    expect(await loaded).toBe(LOADED)

    const here = next()
    const own = { number: HOME, birth: BIRTH, lockName: "its own", life: "page", name: "volume" }
    const setup = { version: TABLES_VERSION, memory, at, core, options: { core }, ...own }
    const asked = ask(setup)
    made.postMessage(
      asked,
      asked !== null && typeof asked === "object" && "port" in asked
        ? [asked.port as MessagePort]
        : [],
    )
    expect(await here).toEqual({ here: true })
    const answer = next()
    expect(await Promise.race([answer, Bun.sleep(QUIET_MS)])).toBeUndefined()
    expect(isUntouched()).toBe(true)
    made.postMessage({ goAhead: false } satisfies GoAhead)
    expect(await answer).toEqual({ otherLocks: true })
    await Bun.sleep(QUIET_MS)
    expect(isUntouched()).toBe(true)
  },
)
