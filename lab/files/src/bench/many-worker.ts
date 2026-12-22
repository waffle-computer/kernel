/// <reference lib="webworker" />
import type { Layout } from "../shared/layout.ts"
import { OwnerStore } from "../shared/owner-store.ts"
import { ReadMode, SharedStore } from "../shared/shared-store.ts"
import { newStat, OpenFlag, ROOT_INO, Store } from "../store.ts"
import { buildTree, checkCopy, must } from "../tree-input.ts"
import { runProgram } from "../wasi.ts"

export const Job = { COPY: "copy", STAT: "stat", CHANGE: "change" } as const
export type Job = (typeof Job)[keyof typeof Job]
export interface ManyOrder {
  memory: SharedArrayBuffer
  at: Layout
  owner: number
  lane?: SharedArrayBuffer
  bell?: SharedArrayBuffer
  readMode: ReadMode
  /** `[0]` turns 1 to start everyone at once, 2 to stop. */
  gate: SharedArrayBuffer
  job: Job
}
const Gate = { RUN: 1, STOP: 2 } as const
const BATCH = 200

/** What one Worker got done between the start and the stop. */
export interface Done { count: number; ms: number; checked: boolean }

async function work(order: ManyOrder): Promise<Done> {
  const store: Store = order.lane ? new OwnerStore(order.memory, order.at, order.owner, order.lane, order.bell!) : new SharedStore(order.memory, order.at, order.owner)
  if (store instanceof SharedStore) store.readMode = order.readMode
  const [cp, rm] = await Promise.all(["cp", "rm"].map(async (n) => WebAssembly.compileStreaming(fetch(`/${n}.wasm`)))) as [WebAssembly.Module, WebAssembly.Module]
  const { files } = buildTree()
  const mine = `x${order.owner}`
  const s = newStat()
  const program = (module: WebAssembly.Module, args: string[]): void => {
    const got = runProgram({ module, args, store, cwd: "/work" })
    if (got.code !== 0) throw new Error(`${args.join(" ")}: ${got.code} ${got.stderr}`)
  }
  const copy = (): void => {
    program(cp, ["cp", "-r", "tree", mine])
    program(rm, ["rm", "-r", mine])
  }
  const jobs: Record<Job, () => number> = {
    [Job.COPY]: () => (copy(), 1),
    [Job.STAT]: () => {
      for (let i = 0; i < BATCH; i++) must(store.stat(ROOT_INO, "/work/tree/d07/f3.txt", true, s), "stat")
      return BATCH
    },
    [Job.CHANGE]: () => {
      for (let i = 0; i < BATCH; i++) must(store.close(must(store.open(ROOT_INO, `/work/${mine}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644), "make")) || store.unlink(ROOT_INO, `/work/${mine}`), "change")
      return BATCH
    },
  }
  const run = jobs[order.job]
  for (let i = 0; i < 6; i++) run()
  const gate = new Int32Array(order.gate)
  postMessage({ ready: true })
  while (Atomics.load(gate, 0) < Gate.RUN) Atomics.wait(gate, 0, 0, 1000)
  const started = performance.now()
  let count = 0
  while (Atomics.load(gate, 0) !== Gate.STOP) count += run()
  const ms = performance.now() - started
  if (order.job !== Job.COPY) return { count, ms, checked: false }
  // The bytes have to be right after all that, too.
  program(cp, ["cp", "-r", "tree", mine])
  checkCopy(store, mine, files)
  return { count, ms, checked: true }
}
addEventListener("message", (event: MessageEvent<ManyOrder>) => {
  work(event.data).then((done) => postMessage({ done }), (error: unknown) => postMessage({ error: String((error as Error).stack ?? error) }))
})
