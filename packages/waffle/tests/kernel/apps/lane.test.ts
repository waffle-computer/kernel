/** A command whose first program runs behind a lane, and the browser gives no Worker for it. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { Bell, makeBell } from "../../../kernel/lane/layout.ts"
import { LANES } from "../../../kernel/lane/runners.ts"
import { loadImage } from "../../../kernel/late/system-image.ts"
import type { Compiled } from "../../../kernel/worker/program.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { bootWith } from "../check.ts"
import { appCount, Errno, exited, Job, NONE, P, startErrnoOf } from "../core.ts"
import { SCRATCH } from "../places.ts"
import { build, call, constant, DROP, type Import } from "../worker/module.ts"
import type { Failed, ToLane, Wanted } from "./lane-worker.ts"
import { pageOn } from "./page.ts"

const HANG_MS = 20_000
const CANNOT_START = 126
const LANE = "/usr/bin/lane"
const ROWS = [{ id: "lane", path: LANE, aliases: [] }]
const NOTHING = build({ imports: [], functions: [{ code: [], export: "_start" }] })
const EXEC: Import = { module: "runtime_proc", name: "exec", params: [I32, I32], results: [I32] }
/** Goes on as `LANE`: a record with the addresses of its path, its arguments and its environment. */
const GOES_ON = build({
  imports: [EXEC],
  functions: [{ code: constant(0).concat(constant(12), call(0), DROP), export: "_start" }],
  data: [
    { at: 0, bytes: new Uint8Array(new Uint32Array([64, 32, 40, 0]).buffer) },
    { at: 32, bytes: new Uint8Array(new Uint32Array([64, 0, 0]).buffer) },
    { at: 64, bytes: new TextEncoder().encode(`${LANE}\0`) },
  ],
})

const folder = await mkdtemp(`${SCRATCH}/kernel-lanes-`)
afterAll(() => rm(folder, { recursive: true }))
await Bun.write(`${folder}/lane.wasm`, NOTHING)
let worker: Worker | undefined
afterEach(() => worker?.terminate())

/** What the page does with a compiled program, and when it is asked for a Worker. */
interface Plan {
  readonly compiled?: (page: Told, compiled: Compiled) => void
  readonly wanted: (page: Told, number: number) => void
}
interface Told {
  send(message: ToLane): void
}
/** The program is there, and is given to Worker 0. Then another spare one is wanted, and 0 turns out to be lost. */
const LOST_WITH_PROGRAM: Plan = {
  compiled: ({ send }, compiled) => send({ compiled }),
  wanted: ({ send }, number) => number === 1 && send({ lost: 0 }),
}
/** Nobody has compiled the program yet, and each Worker is lost at once. */
const LOST_BEFORE_PROGRAM: Plan = { wanted: ({ send }, lost) => send({ lost }) }

/** `early` is a program that this Worker is given before it exists. */
async function open(plan: Plan, early?: string) {
  const bell = { worker: LANES, words: new Int32Array(makeBell()) }
  const lane = new Worker(new URL("./lane-worker.ts", import.meta.url))
  worker = lane
  const told: Told = {
    send(message) {
      lane.postMessage(message)
      host.kernel.wakeWorker(LANES)
    },
  }
  const host = await bootWith(ROWS, (id) => `${folder}/${id}.wasm`, undefined, {
    bell,
    lanes: ["lane"],
    diagnostic: () => {},
    share: (compiled) => plan.compiled?.(told, compiled),
  })
  host.files.putNow("/goes-on", GOES_ON, 0o755)
  const broken = Promise.withResolvers<never>()
  const up = Promise.withResolvers<void>()
  lane.onerror = ({ message }) => broken.reject(new Error(message))
  lane.onmessage = ({ data }: MessageEvent<Wanted | Failed>) => {
    if ("failed" in data) return broken.reject(new Error(data.failed))
    up.resolve()
    plan.wanted(told, data.wanted)
  }
  const { memory, at } = host.kernel
  const image = await loadImage(ROWS, async () => NOTHING)
  const page = pageOn(host)
  const pid = early === undefined ? NONE : page.start(early)
  // Worker 0 gives it away, and that rings.
  while (early !== undefined && Atomics.load(bell.words, Bell.Rings) === 0) await Bun.sleep(1)
  lane.postMessage({ memory, at, bell, image } satisfies ToLane)
  await Promise.race([up.promise, broken.promise])
  return { ...page, pid, ended: () => Promise.race([page.ended(), broken.promise]) }
}

test.each([
  ["it has been given the program", LOST_WITH_PROGRAM],
  ["the program is still being compiled", LOST_BEFORE_PROGRAM],
])(
  "a command says that it could not begin when its Worker is lost and %s",
  async (_, plan) => {
    const { start, ended, kernel } = await open(plan)
    const pid = start(LANE)
    const [who, status] = await ended()
    expect([who, startErrnoOf(status)]).toEqual([pid, Errno.AGAIN])
    expect(appCount(kernel, pid)).toBe(0)
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test.each([
  ["it has been given the program", LOST_WITH_PROGRAM],
  ["the program is still being compiled", LOST_BEFORE_PROGRAM],
])(
  "a command that goes on as such a program had begun, when its Worker is lost and %s",
  async (_, plan) => {
    const { start, ended, kernel } = await open(plan)
    const pid = start("/goes-on")
    expect(await ended()).toEqual([pid, exited(CANNOT_START)])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test(
  "a program that this Worker was given before it was there is found without another wake",
  async () => {
    const { pid, kernel } = await open({ wanted: () => {} }, LANE)
    const slots = Array.from({ length: kernel.at.processes }, (_, slot) => slot)
    const slot = slots.find((each) => kernel.proc(each, P.Pid) === pid)!
    expect(kernel.proc(slot, P.Worker)).toBe(LANES)
    while (kernel.proc(slot, P.Job) !== Job.None) await Bun.sleep(1)
  },
  HANG_MS,
)
