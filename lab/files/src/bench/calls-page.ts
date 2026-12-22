import { DiskState, Head, LAB_SIZES, layoutOf } from "../shared/layout.ts"
import { Bell, LANE_BYTES } from "../shared/owner-store.ts"
import { ReadMode, SharedStore } from "../shared/shared-store.ts"
import type { CallsOrder } from "./calls-worker.ts"

const talk = <T>(worker: Worker, message: unknown, key: string): Promise<T> =>
  new Promise((resolve, reject) => {
    worker.onerror = (e) => reject(new Error(e.message))
    worker.onmessage = (e: MessageEvent<Record<string, unknown>>) => {
      if (e.data.error) reject(new Error(String(e.data.error)))
      else if (key in e.data) resolve(e.data[key] as T)
    }
    worker.postMessage(message)
  })

/** Mean per commit, new log files included. */
function perCommit(w: Int32Array): Record<string, number> | undefined {
  const n = w[Head.COMMITS]!
  if (n === 0) return undefined
  const each = (sum: number): number => Math.round(sum / n) / 1000
  return { lockHeld: each(w[Head.LOCK_US]!), write: each(w[Head.WRITE_US]!), flush: each(w[Head.FLUSH_US]!), kib: Math.round(w[Head.LOG_BYTES]! / n / 1024) }
}
/** Mean per checkpoint. Nobody can change a file while one runs. */
function perCheckpoint(w: Int32Array): Record<string, number> | undefined {
  const n = w[Head.CHECKPOINTS]!
  if (n === 0) return undefined
  return { count: n, ms: Math.round(w[Head.CHECKPOINT_US]! / n) / 1000, kib: Math.round(w[Head.CHECKPOINT_BYTES]! / n / 1024) }
}
async function shared(durable: boolean, readMode: ReadMode, budget: number): Promise<unknown> {
  const at = layoutOf(LAB_SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const program = new Worker("/calls-worker.js", { type: "module" })
  let disk: Worker | undefined
  try {
    if (durable) {
      disk = new Worker("/lab-disk-worker.js", { type: "module" })
      await talk(disk, { memory, at, name: "shared-log" }, "ready")
    } else SharedStore.format(memory, at, false)
    const result = await talk<object>(program, { kind: "shared", readMode, durable, memory, at, owner: 2, budget } satisfies CallsOrder, "ok")
    const w = new Int32Array(memory)
    return { ...result, commits: w[Head.COMMITS], perCommitMs: perCommit(w), checkpoint: perCheckpoint(w), pagesLeft: w[Head.PAGES_LEFT], sharedBytes: at.bytes, diskState: Object.keys(DiskState)[w[Head.DISK_IDLE]!] }
  } finally {
    program.terminate()
    disk?.terminate()
  }
}
/** Option 2: a second Worker makes every change. `spinMs` is how long it looks for more work before it sleeps. */
async function owned(spinMs: number, budget: number): Promise<unknown> {
  const at = layoutOf(LAB_SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  const lane = new SharedArrayBuffer(LANE_BYTES)
  const bell = new SharedArrayBuffer(Bell.WORDS * 4)
  const keeper = new Worker("/lab-owner-worker.js", { type: "module" })
  const program = new Worker("/calls-worker.js", { type: "module" })
  try {
    await talk(keeper, { memory, at, lanes: [{ lane, owner: 2 }], bell, spinMs }, "ready")
    return await talk(program, { kind: "owner", durable: false, memory, at, owner: 2, lane, bell, budget } satisfies CallsOrder, "ok")
  } finally {
    program.terminate()
    keeper.terminate()
  }
}
async function tree(durable: boolean, budget: number): Promise<unknown> {
  const program = new Worker("/calls-worker.js", { type: "module" })
  try {
    return await talk(program, { kind: "tree", durable, owner: 2, budget } satisfies CallsOrder, "ok")
  } finally {
    program.terminate()
  }
}

;(globalThis as unknown as { lab: unknown }).lab = async (arg: { budget?: number; only?: string[] }) => {
  const budget = arg.budget ?? 6000
  const cases: Record<string, () => Promise<unknown>> = {
    "4 tree, RAM": () => tree(false, budget),
    "3 shared, RAM": () => shared(false, ReadMode.SEQUENCE, budget),
    "3 shared, lock for reads, RAM": () => shared(false, ReadMode.LOCK, budget),
    "2 one owner Worker that sleeps when idle, RAM": () => owned(0, budget),
    "2 one owner Worker that looks for work for 1 ms, RAM": () => owned(1, budget),
    "4 tree, OPFS": () => tree(true, budget),
    "3 shared, OPFS": () => shared(true, ReadMode.SEQUENCE, budget),
  }
  const out: Record<string, unknown> = { isolated: crossOriginIsolated }
  for (const name of arg.only ?? Object.keys(cases)) out[name] = await cases[name]!().catch((error: Error) => ({ error: error.message.slice(0, 800) }))
  return out
}
