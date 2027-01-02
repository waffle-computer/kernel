/** A page with the Worker that answers all lanes. The page and the Worker for all other programs are in one thread. */
import type { NumberedAdapter } from "../../../kernel/lane/adapters.ts"
import { Handing, movedWith } from "../../../kernel/lane/handing.ts"
import { Bell, makeBell } from "../../../kernel/lane/layout.ts"
import type { RefusedStart, RunnerInit, Starting } from "../../../kernel/lane/messages.ts"
import { LANES, NONE, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import { compileForLanes, modulesFrom } from "../../../kernel/core/load.ts"
import { loadImage, SystemImage } from "../../../kernel/late/system-image.ts"
import type { Vouched } from "../../../kernel/late/vouched.ts"
import { tellClock } from "../../../kernel/worker/page-clock.ts"
import type { HostOptions } from "../../../kernel/worker/options.ts"
import type { Compiled } from "../../../kernel/worker/program.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootImage, pageFor } from "../check.ts"
import { buildOf, coreNamed } from "../core/builds.ts"
import { coreFile } from "../core/files.ts"
import type { ToWaiting } from "../../../kernel/lane/lane-host.ts"
import type { FromLane, ToLane } from "./lane-worker.ts"
import type { OwnCore } from "./own-core.ts"
import { type Page, pageOn } from "./page.ts"

/** What the page does with a program that was compiled here, and when it is asked for a Worker. */
export interface Plan {
  readonly compiled?: (page: Told, compiled: Compiled) => void
  /** Answers who takes here what this Worker is given while it waits, if anybody does. */
  readonly wanted: (page: Told, number: number, init: RunnerInit) => Taker | undefined
  /** A program waits for a port. */
  readonly starting?: () => void
  /** No start needs this adapter any more, which had no file any more. */
  readonly unneeded?: (adapter: number) => void
}
export type Taker = (given: ToWaiting) => void
export interface Told {
  send(message: ToLane): void
}
export interface Lanes extends Page, Told {
  /** The process of `early`. */
  readonly pid: number
  readonly vouched: Vouched
  /** What the page heard of programs whose adapters failed. */
  readonly refused: readonly RefusedStart[]
  /** Programs that wait for a port, and Workers that nobody needs any more, in their order until this Worker is not needed. */
  newsUntil(runner: number): Promise<readonly (Starting | number)[]>
  /** Rejects when the Worker that answers has given up, and says why. */
  readonly broken: Promise<never>
  /** Ends that Worker and the one in this thread. */
  close(): void
}
/** The one that `bootImage` gives to a program behind a lane. */
export const ADAPTER: NumberedAdapter = {
  number: 1,
  url: "/adapter.js",
  connects: false,
}
/** `kept` is for the Worker in this thread. */
export interface LanesOptions extends Partial<OwnCore>, Pick<HostOptions, "kept"> {
  /** A program that this Worker is given before it exists. */
  readonly early?: string
  /** What is done meanwhile. */
  readonly between?: (host: SuspendHost) => void | Promise<void>
  /** Those that the page has told of by then. */
  readonly adapters?: readonly NumberedAdapter[]
  /** So often this Worker looks for the next call before it takes a turn. */
  readonly spins?: number | undefined
  /** How a program gets to its Worker. */
  readonly handing?: Handing | undefined
  /** This Worker never gets a byte of a program's file. */
  readonly isStuck?: boolean
  /** Lets the test hold a turn of this Worker, see `Hold`. */
  readonly hold?: Int32Array
  /** What the Worker for all other programs tells. */
  readonly diagnostic?: (text: string) => void
}

/** Each program gets a Worker, which is kept in `workers` so that the test can end it. */
export const givesWorkers = (workers: Worker[]): Plan => ({
  compiled: ({ send }, compiled) => send({ compiled }),
  wanted: ({ send }, number, init) => {
    const runner = new Worker(new URL("./lane-runner.ts", import.meta.url))
    workers.push(runner)
    tellClock(runner)
    runner.onerror = () => send({ lost: number, hasLived: false })
    runner.postMessage(init, movedWith(init))
    return init.port ? undefined : (given) => runner.postMessage(given)
  },
})

async function moduleForLanes(): Promise<WebAssembly.Module> {
  const core = coreNamed(process.env.LAB_CORE)
  return compileForLanes(modulesFrom(buildOf(core, coreFile)))
}
/** The page has a message for the Worker that answers, which reads it once its wake word has moved and its bell has rung. */
function wakeLanes({ page }: ReturnType<typeof pageFor>, bell: Int32Array): void {
  const wakes = (): number => Atomics.load(page.words, WORKER_BASE + LANES * W.WORDS + W.Wake)
  const rings = (): number => Atomics.load(bell, Bell.Rings)
  const before = { wakes: wakes(), rings: rings() }
  page.wakeWorker(LANES)
  if (wakes() === before.wakes || rings() === before.rings)
    throw new Error("the Worker for lanes did not hear the wake")
}
/** `lanes` are those of the `programs` that run behind a lane. */
export async function openLanes(
  programs: Readonly<Record<string, Uint8Array>>,
  lanes: readonly string[],
  plan: Plan,
  {
    early,
    between,
    adapters = [ADAPTER],
    spins,
    handing = Handing.Port,
    isStuck,
    hold,
    ...own
  }: LanesOptions = {},
): Promise<Lanes> {
  const rows = Object.keys(programs).map((id) => ({ id, path: `/usr/bin/${id}`, aliases: [] }))
  const image = await loadImage(rows, async (id) => programs[id]!)
  const bell = { worker: LANES, words: new Int32Array(makeBell()) }
  const worker = new Worker(new URL("./lane-worker.ts", import.meta.url))
  const told: Told = {
    send(message) {
      worker.postMessage(message)
      wakeLanes(pageFor(host.files), bell.words)
    },
  }
  const host = await bootImage(new SystemImage(image), undefined, {
    bell,
    lanes,
    diagnostic: () => {},
    share: (compiled) => plan.compiled?.(told, compiled),
    ...own,
  })
  const refused: RefusedStart[] = []
  const news: (Starting | number)[] = []
  const takers = new Map<number, Taker | undefined>()
  const broken = Promise.withResolvers<never>()
  const up = Promise.withResolvers<void>()
  worker.onerror = ({ message }) => broken.reject(new Error(message))
  worker.onmessage = ({ data }: MessageEvent<FromLane>) => {
    if ("failed" in data) return broken.reject(new Error(data.failed))
    if ("compiled" in data) return host.learn(data.compiled)
    if ("refused" in data) return void refused.push(data.refused)
    if ("spent" in data) return void news.push(data.spent)
    if ("waiting" in data) return takers.get(data.waiting)?.(data.given)
    if ("unneeded" in data) return plan.unneeded?.(data.unneeded)
    if ("starting" in data) {
      news.push(data.starting)
      return plan.starting?.()
    }
    up.resolve()
    const take = plan.wanted(told, data.wanted, data.init)
    const { port } = data.init
    if (port && take) port.onmessage = ({ data }: MessageEvent<ToWaiting>) => take(data)
    else takers.set(data.wanted, take)
  }
  const { memory, at } = host.kernel
  const page = await pageOn(host)
  const pid = early === undefined ? NONE : page.start(early)
  // Worker 0 gives it away, and that rings.
  while (early !== undefined && Atomics.load(bell.words, Bell.Rings) === 0) await Bun.sleep(1)
  await between?.(host)
  const inRust = { core: host.core.modules, module: await moduleForLanes() }
  worker.postMessage({
    ...inRust,
    memory,
    at,
    bell,
    image,
    adapters,
    spins,
    handing,
    isStuck,
    hold,
  } satisfies ToLane)
  await Promise.race([up.promise, broken.promise])
  return {
    ...page,
    ...told,
    pid,
    vouched: host.image.vouched,
    refused,
    broken: broken.promise,
    async newsUntil(runner) {
      while (!news.includes(runner)) await Promise.race([Bun.sleep(1), broken.promise])
      return news.splice(0)
    },
    ended: () => Promise.race([page.ended(), broken.promise]),
    close() {
      worker.terminate()
      host.stop()
    },
  }
}
