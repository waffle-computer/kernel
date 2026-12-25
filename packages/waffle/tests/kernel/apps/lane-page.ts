/** A page with the Worker that answers all lanes. The page and the Worker for all other programs are in one thread. */
import { mkdtemp, rm } from "node:fs/promises"
import { Bell, makeBell } from "../../../kernel/lane/layout.ts"
import type { RunnerInit } from "../../../kernel/lane/messages.ts"
import { LANES } from "../../../kernel/core.ts"
import { loadImage, SystemImage } from "../../../kernel/late/system-image.ts"
import { makeVouched, type Vouched } from "../../../kernel/late/vouched.ts"
import { tellClock } from "../../../kernel/worker/page-clock.ts"
import type { Compiled } from "../../../kernel/worker/program.ts"
import { bootWith } from "../check.ts"
import { NONE } from "../core.ts"
import { SCRATCH } from "../places.ts"
import type { FromLane, ToLane } from "./lane-worker.ts"
import { type Page, pageOn } from "./page.ts"

/** What the page does with a program that was compiled here, and when it is asked for a Worker. */
export interface Plan {
  readonly compiled?: (page: Told, compiled: Compiled) => void
  readonly wanted: (page: Told, number: number, init: RunnerInit) => void
}
export interface Told {
  send(message: ToLane): void
}
export interface Lanes extends Page {
  /** The process of `early`. */
  readonly pid: number
  readonly vouched: Vouched
  /** Rejects when the Worker that answers has given up, and says why. */
  readonly broken: Promise<never>
  /** Ends that Worker. */
  close(): void
}

/** Each program gets a Worker, which is kept in `workers` so that the test can end it. */
export const givesWorkers = (workers: Worker[]): Plan => ({
  compiled: ({ send }, compiled) => send({ compiled }),
  wanted: ({ send }, number, init) => {
    const runner = new Worker(new URL("./lane-runner.ts", import.meta.url))
    workers.push(runner)
    tellClock(runner)
    runner.onerror = () => send({ lost: number, hasLived: false })
    runner.postMessage(init, [init.port])
  },
})

/**
 * `lanes` are those of the `programs` that run behind a lane, and `early` is one that this Worker is given before it exists. It
 * looks for the next call `spins` times before it takes a turn.
 */
export async function openLanes(
  programs: Readonly<Record<string, Uint8Array>>,
  lanes: readonly string[],
  plan: Plan,
  { early, spins }: { readonly early?: string; readonly spins?: number } = {},
): Promise<Lanes> {
  const rows = Object.keys(programs).map((id) => ({ id, path: `/usr/bin/${id}`, aliases: [] }))
  const folder = await mkdtemp(`${SCRATCH}/kernel-lanes-`)
  for (const [id, bytes] of Object.entries(programs)) await Bun.write(`${folder}/${id}.wasm`, bytes)
  const bell = { worker: LANES, words: new Int32Array(makeBell()) }
  const worker = new Worker(new URL("./lane-worker.ts", import.meta.url))
  const told: Told = {
    send(message) {
      worker.postMessage(message)
      host.kernel.wakeWorker(LANES)
    },
  }
  const host = await bootWith(rows, (id) => `${folder}/${id}.wasm`, undefined, {
    bell,
    lanes,
    diagnostic: () => {},
    share: (compiled) => plan.compiled?.(told, compiled),
  })
  await rm(folder, { recursive: true })
  const broken = Promise.withResolvers<never>()
  const up = Promise.withResolvers<void>()
  worker.onerror = ({ message }) => broken.reject(new Error(message))
  worker.onmessage = ({ data }: MessageEvent<FromLane>) => {
    if ("failed" in data) return broken.reject(new Error(data.failed))
    if ("compiled" in data) return host.learn(data.compiled)
    up.resolve()
    plan.wanted(told, data.wanted, data.init)
  }
  const { memory, at } = host.kernel
  const loaded = await loadImage(rows, async (id) => programs[id]!)
  const image = { ...loaded, vouched: makeVouched() }
  const page = await pageOn(host)
  const pid = early === undefined ? NONE : page.start(early)
  // Worker 0 gives it away, and that rings.
  while (early !== undefined && Atomics.load(bell.words, Bell.Rings) === 0) await Bun.sleep(1)
  worker.postMessage({ memory, at, bell, image, lanes, spins } satisfies ToLane)
  await Promise.race([up.promise, broken.promise])
  return {
    ...page,
    pid,
    vouched: new SystemImage(image).vouched,
    broken: broken.promise,
    ended: () => Promise.race([page.ended(), broken.promise]),
    close: () => worker.terminate(),
  }
}
