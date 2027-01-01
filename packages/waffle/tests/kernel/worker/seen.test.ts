/** A Worker leaves everything alone that others use until the page has seen that it lives. The scripts are the real ones. */
import { afterEach, expect, test } from "bun:test"
import { LANES_FILE } from "../../../kernel/core/source.ts"
import { areaOf } from "../../../kernel/core/tables.ts"
import { Handing } from "../../../kernel/lane/handing.ts"
import type { ToWaiting } from "../../../kernel/lane/lane-host.ts"
import { type LaneBuffers, makeBell, makeLane } from "../../../kernel/lane/layout.ts"
import type { LaneSetup } from "../../../kernel/lane/messages.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { DISK_OWNER, HOME, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import { TABLES_VERSION } from "../../../kernel/tables-version.ts"
import { tellClock } from "../../../kernel/worker/page-clock.ts"
import type { GoAhead } from "../../../kernel/worker/start/seen.ts"
import { buildOf, Core, modulesFor } from "../core/builds.ts"
import { coreFile } from "../core/files.ts"
import { memoryFor } from "../page/api/memory.ts"
import { ADAPTER, type Done, FREE, LOADED, LOOK, OWN } from "./unseen-worker.ts"

const at = kernelLayout({ pages: 256, processes: 64 })
const BIRTH = 1
/** In the areas of the Workers. One that links its core clears its own first. */
const LEFT_OVER = 0xa5
// In every run: the real scripts have nothing of what the other builds import.
const plain = await modulesFor(Core.RUST, coreFile, at)
const module = await WebAssembly.compile(await buildOf(Core.RUST, coreFile)(LANES_FILE))
const handing = Handing.Port
const lanes: LaneSetup = { spare: 0, awaitsFirst: false, handing, adapters: [], module }
/** What a Worker for one program waits for. */
const PROGRAM = [
  { ahead: ADAPTER },
  { name: "one", module, adapter: { number: 1, url: ADAPTER, connects: false } },
] as unknown as readonly ToWaiting[]

let worker: Worker | undefined
afterEach(() => worker?.terminate())

interface Asked {
  readonly setup: object
  /** What it shares with others beside the tables. */
  readonly lane?: LaneBuffers
  /** Where its program comes from. */
  readonly port?: MessagePort
  /** Or the page passes it on, right behind the setup. */
  readonly passedOn?: readonly ToWaiting[]
}
const inTables = (setup: object): Asked => ({ setup: { setup, lanes } })
function inLane(setup: object): Asked {
  const lane = makeLane(makeBell())
  const { port1: port, port2 } = new MessageChannel()
  return { setup: { ...setup, lane, port: port2 }, lane, port }
}
function inLaneOverPage(setup: object): Asked {
  const lane = makeLane(makeBell())
  return { setup: { ...setup, lane }, lane, passedOn: PROGRAM }
}
const inErasure = (setup: object): Asked => ({
  setup: { ...setup, erase: true, programs: [], handoffTimeoutMs: 0 },
})
/** And how many locks it needs before the page looks. */
const WORKERS = [
  ["runs programs", "worker/worker.ts", inTables, 1],
  ["answers lanes", "lane/worker.ts", inTables, 1],
  ["runs one program", "lane/runner.ts", inLane, 1],
  ["runs one program that the page passes on", "lane/runner.ts", inLaneOverPage, 1],
  ["has the disk", "page/disk-worker.ts", (setup: object): Asked => ({ setup }), 2],
  ["erases a volume", "page/disk-worker.ts", inErasure, 2],
] as const

/** What it says, one after another. */
function wordsOf(made: Worker): () => Promise<unknown> {
  const words = new ReadableStream<unknown>({
    start(said) {
      made.onmessage = ({ data }) => said.enqueue(data)
      made.onerror = ({ message }) => said.error(new Error(message))
    },
  }).getReader()
  return async () => (await words.read()).value
}
/** One that has its locks and waits for the page. */
async function startUnseen(path: string, ask: (setup: object) => Asked, locks: number) {
  const { memory, core } = memoryFor(at, plain)
  new Int32Array(memory)[WORKER_BASE + HOME * W.WORDS + W.Birth] = BIRTH
  for (const owner of [HOME, DISK_OWNER]) areaOf(core, at, owner).fill(LEFT_OVER)
  const made = new Worker(new URL("unseen-worker.ts", import.meta.url))
  worker = made
  tellClock(made)
  const next = wordsOf(made)
  made.postMessage(new URL(`../../../kernel/${path}`, import.meta.url).href)
  expect(await next()).toBe(LOADED)

  const own = { number: HOME, birth: BIRTH, name: "volume", ...OWN }
  const image = { entries: [], bytes: new SharedArrayBuffer(0) }
  const known = { known: [], knownFiles: [], memories: [] }
  const all = { version: TABLES_VERSION, memory, at, core, options: { core }, image }
  const { setup, lane, port, passedOn = [] } = ask({ ...all, ...known, ...own })
  const shared = [memory].concat(lane ? [lane.control, lane.window, lane.bell] : [])
  const before = shared.map((buffer) => new Uint8Array(buffer).slice())
  const isTouched = (): boolean =>
    shared.some((buffer, i) => Buffer.compare(before[i]!, new Uint8Array(buffer)) !== 0)
  made.postMessage(setup, "port" in setup ? [setup.port as MessagePort] : [])
  for (const message of passedOn) made.postMessage(message)

  const isDone = (word: unknown): word is Done =>
    typeof word === "object" && word !== null && "locks" in word
  /** Whether it has said anything or done more than that by the time it comes to the question. */
  const hasBegun = async (way: Worker | MessagePort = port ?? made): Promise<boolean> => {
    way.postMessage(LOOK)
    const word = await next()
    return !isDone(word) || word.locks > locks || isTouched()
  }
  // Its own locks aren't free yet. Nobody can find it by them, so it says nothing.
  expect(await hasBegun(made)).toBe(false)
  made.postMessage(FREE)
  expect(await next()).toMatchObject({ here: true })
  // The harness listens at the port already, and that starts it in Bun. So nothing may come before the Worker listens too.
  for (const message of PROGRAM) port?.postMessage(message)
  const answer = (goAhead: boolean): void => made.postMessage({ goAhead } satisfies GoAhead)
  return { next, hasBegun, answer }
}
test.each(WORKERS)(
  "the Worker that %s waits for the page's look at its lock, and stops when that is free",
  async (_, path, ask, locks) => {
    const { next, hasBegun, answer } = await startUnseen(path, ask, locks)
    expect(await hasBegun()).toBe(false)
    answer(false)
    expect(await next()).toEqual({ otherLocks: true })
    expect(await hasBegun()).toBe(false)
  },
)
// So the test above sees it when one begins.
test.each(WORKERS)(
  "the Worker that %s begins once the page has seen its lock",
  async (_, path, ask, locks) => {
    const { hasBegun, answer } = await startUnseen(path, ask, locks)
    answer(true)
    while (!(await hasBegun())) {
      // It goes on between two looks.
    }
  },
)
