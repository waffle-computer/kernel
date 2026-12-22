/** Several programs at once on one file state: does the single lock hold them up? */
import { check } from "../shared/check.ts"
import { layoutOf } from "../shared/layout.ts"
import { Bell, LANE_BYTES } from "../shared/owner-store.ts"
import { ReadMode, SharedStore } from "../shared/shared-store.ts"
import { buildTree, seedTree } from "../tree-input.ts"
import type { Done, ManyOrder } from "./many-worker.ts"

const AT = layoutOf({ inodes: 8192, dentries: 16384, handles: 512, pages: 8192 })
const PAGE_OWNER = 60
const Gate = { RUN: 1, STOP: 2 } as const
type Job = ManyOrder["job"]

const answer = <T>(worker: Worker, key: string): Promise<T> =>
  new Promise((resolve, reject) => {
    worker.addEventListener("error", (e) => reject(new Error(e.message)))
    worker.addEventListener("message", (e: MessageEvent<Record<string, unknown>>) => {
      if (e.data.error) reject(new Error(String(e.data.error)))
      else if (key in e.data) resolve(e.data[key] as T)
    })
  })

interface Setup { jobs: Job[]; readMode: ReadMode; ownerWorker?: boolean }
/** Work done per millisecond by each Worker, in the order of `jobs`. */
async function together(setup: Setup, ms: number): Promise<number[]> {
  const memory = new SharedArrayBuffer(AT.bytes)
  SharedStore.format(memory, AT, false)
  const store = new SharedStore(memory, AT, PAGE_OWNER)
  store.lock.mayPark = false
  seedTree(store, buildTree().files)
  const gate = new SharedArrayBuffer(4)
  const bell = new SharedArrayBuffer(Bell.WORDS * 4)
  const lanes = setup.ownerWorker ? setup.jobs.map((_, i) => ({ lane: new SharedArrayBuffer(LANE_BYTES), owner: i + 2 })) : []
  const workers: Worker[] = []
  try {
    if (setup.ownerWorker) {
      const keeper = new Worker("/lab-owner-worker.js", { type: "module" })
      workers.push(keeper)
      const ready = answer(keeper, "ready")
      keeper.postMessage({ memory, at: AT, lanes, bell, spinMs: 1 })
      await ready
    }
    const programs = setup.jobs.map((job, i) => {
      const worker = new Worker("/many-worker.js", { type: "module" })
      workers.push(worker)
      const ready = answer(worker, "ready")
      const done = answer<Done>(worker, "done")
      const lane = lanes[i]?.lane
      worker.postMessage({ memory, at: AT, owner: i + 2, readMode: setup.readMode, gate, job, ...(lane ? { lane, bell } : {}) } satisfies ManyOrder)
      return { ready, done }
    })
    await Promise.all(programs.map((p) => p.ready))
    const w = new Int32Array(gate)
    Atomics.store(w, 0, Gate.RUN)
    Atomics.notify(w, 0)
    await new Promise((r) => setTimeout(r, ms))
    Atomics.store(w, 0, Gate.STOP)
    const all = await Promise.all(programs.map((p) => p.done))
    const bad = check(store)
    if (bad.length > 0) throw new Error(bad.join("; "))
    return all.map((d) => d.count / d.ms)
  } finally {
    for (const worker of workers) worker.terminate()
  }
}

const sum = (rates: readonly number[]): number => rates.reduce((a, b) => a + b, 0)
const round = (n: number): number => Math.round(n * 100) / 100
const times = (n: number, job: Job): Job[] => Array.from({ length: n }, () => job)

;(globalThis as unknown as { lab: unknown }).lab = async (arg: { ms?: number }) => {
  const ms = arg.ms ?? 700
  const out: Record<string, unknown> = {}
  const modes = { "3 shared": { readMode: ReadMode.SEQUENCE }, "3 shared, lock for reads": { readMode: ReadMode.LOCK }, "2 owner Worker": { readMode: ReadMode.SEQUENCE, ownerWorker: true } }
  for (const [name, mode] of Object.entries(modes)) {
    const row: Record<string, number> = {}
    // Mean time of one `cp -r` and `rm -r` as each program sees it.
    for (const n of [1, 2, 4, 6]) row[`${n} copying: ms per copy and remove`] = round(n / sum(await together({ jobs: times(n, "copy"), ...mode }, ms)))
    for (const n of [1, 4]) row[`${n} only stat: µs per stat`] = round((1000 * n) / sum(await together({ jobs: times(n, "stat"), ...mode }, ms / 2)))
    const [changes, ...stats] = await together({ jobs: ["change", ...times(4, "stat")], ...mode }, ms / 2)
    row["4 stat beside 1 that makes and removes a file: µs per stat"] = round((1000 * 4) / sum(stats))
    row["the one that makes and removes: µs per pair"] = round(1000 / changes!)
    out[name] = row
  }
  return out
}
