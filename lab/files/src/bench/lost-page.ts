import { watchDisk } from "../shared/disk-watch.ts"
import { Head, layoutOf, LOCK_OWNER } from "../shared/layout.ts"
import type { LostOrder } from "./lost-worker.ts"
import { DISK_OWNER } from "./owners.ts"
import { summary } from "./stats.ts"

const AT = layoutOf({ inodes: 256, dentries: 512, handles: 32, pages: 512 })
const ANSWER_MS = 15_000
const PROGRAMS = [2, 3]
interface Ended { errno: number; heardAt: number; round: number; isRight: boolean; [key: string]: unknown }

const hear = <T>(worker: Worker, key: string, message?: unknown): Promise<T> =>
  new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error(`no "${key}" after ${ANSWER_MS} ms`)), ANSWER_MS)
    worker.addEventListener("error", (e) => reject(new Error(e.message)))
    worker.addEventListener("message", (e: MessageEvent<Record<string, unknown>>) => {
      if (e.data.error) reject(new Error(String(e.data.error)))
      else if (key in e.data) resolve(e.data[key] as T)
    })
    if (message) worker.postMessage(message)
  })

/** Two programs sync without a pause. Their disk Worker disappears. Both must hear of it. */
async function round(turn: number): Promise<object> {
  const memory = new SharedArrayBuffer(AT.bytes)
  const w = new Int32Array(memory)
  const name = `lost-${turn}`
  const disk = new Worker("/lab-disk-worker.js", { type: "module" })
  await hear(disk, "ready", { memory, at: AT, name, checkpointAt: 1 << 16 })
  watchDisk(name, w, AT, DISK_OWNER, new AbortController().signal)
  const programs = PROGRAMS.map(() => new Worker("/lost-worker.js", { type: "module" }))
  try {
    const ended = programs.map((program) => hear<Ended>(program, "ended"))
    await Promise.all(programs.map((program, i) => hear(program, "started", { memory, at: AT, owner: PROGRAMS[i]! } satisfies LostOrder)))
    await new Promise((r) => setTimeout(r, 20 + Math.random() * 200))
    const lockedBy = Atomics.load(w, Head.LOCK) & LOCK_OWNER
    const gone = performance.timeOrigin + performance.now()
    disk.terminate()
    const answers = await Promise.all(ended)
    return {
      ok: answers.every((a) => a.errno < 0 && a.isRight && Number(a.syncAgain) < 0 && Number(a.writeAgain) < 0 && Number(a.makeAgain) < 0),
      heardMs: answers.map((a) => a.heardAt - gone), lockedBy, answers,
    }
  } finally {
    for (const program of programs) program.terminate()
  }
}

;(globalThis as unknown as { lab: unknown }).lab = async (arg: { rounds?: number }) => {
  const rows: Record<string, unknown>[] = []
  for (let i = 0; i < (arg.rounds ?? 20); i++) rows.push({ ...(await round(i).catch((error: Error) => ({ ok: false, error: error.message }))) })
  const heard = rows.flatMap((row) => (row.heardMs as number[] | undefined) ?? [])
  const root = await navigator.storage.getDirectory()
  for (let i = 0; i < rows.length; i++) await root.removeEntry(`lost-${i}`).catch(() => undefined)
  return { rounds: rows.length, passed: rows.filter((row) => row.ok).length, diedWithTheLock: rows.filter((row) => row.lockedBy === DISK_OWNER).length, heardMs: heard.length > 0 ? summary(heard) : undefined, rows }
}
