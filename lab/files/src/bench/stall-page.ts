import { Head, LoadField, layoutOf } from "../shared/layout.ts"
import type { DiskOrder } from "./lab-disk-worker.ts"
import { type StallOrder, StallTask } from "./stall-worker.ts"

/**
 * A flush that does not end. The runner holds up every `fdatasync` of the browser between two calls of `holdFlushes`.
 * Who has to wait, who can go on, and is everything there afterwards? Needs `--preload` with sync-count.c.
 */
const AT = layoutOf({ inodes: 1024, dentries: 2048, handles: 32, pages: 1024 })
const NAME = "stall"
const HOLD_MS = 20_000
const LIMIT_MS = 60_000
declare function holdFlushes(isHeld: boolean): Promise<void>
interface Done { at: number; errno?: number; isWhole?: boolean }

const now = (): number => performance.timeOrigin + performance.now()
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const hear = <T>(worker: Worker, key: string, message: unknown, state: () => string): Promise<T> =>
  new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error(`no "${key}" after ${LIMIT_MS} ms, ${state()}`)), LIMIT_MS)
    worker.addEventListener("error", (e) => reject(new Error(e.message)))
    worker.addEventListener("message", (e: MessageEvent<Record<string, unknown>>) => {
      if (e.data.error) reject(new Error(String(e.data.error)))
      else if (key in e.data) resolve((key === "ready" ? e.data : e.data[key]) as T)
    })
    worker.postMessage(message)
  })

/** Who waits for whom, for the error of a run that hangs. */
function describe(memory: SharedArrayBuffer): string {
  const w = new Int32Array(memory)
  const heads = [Head.LOCK, Head.DISK_IDLE, Head.DISK_WAKE, Head.SYNC_WANT, Head.SYNC_DONE, Head.SYNC_ERRNO, Head.COMMITTING, Head.COMMITS, Head.DIRTY_PAGE_COUNT, Head.PAGES_LEFT, Head.FULL, Head.FAILED, Head.FILE_STATE]
  const loads = [2, 3, 4, 5, 6].map((owner) => Array.from(w.subarray(Head.LOADS + owner * LoadField.WORDS, Head.LOADS + owner * LoadField.WORDS + 5)).join(" "))
  return `${heads.map((head) => `${Head[head]} ${w[head]}`).join(", ")}, loads ${loads.join(" | ")}`
}

interface Session { run(owner: number, task: StallTask): Promise<Done>; kill(owner: number): void; stop(): void }
async function open(): Promise<Session> {
  const memory = new SharedArrayBuffer(AT.bytes)
  const disk = new Worker("/lab-disk-worker.js", { type: "module" })
  await hear(disk, "ready", { memory, at: AT, name: NAME } satisfies DiskOrder, () => describe(memory))
  const programs = new Map<number, Worker>()
  return {
    run(owner, task) {
      const program = programs.get(owner) ?? new Worker("/stall-worker.js", { type: "module" })
      programs.set(owner, program)
      return hear<Done>(program, "done", { memory, at: AT, owner, task } satisfies StallOrder, () => `${owner} ${task}: ${describe(memory)}`)
    },
    kill: (owner) => programs.get(owner)!.terminate(),
    stop() {
      for (const program of programs.values()) program.terminate()
      disk.terminate()
    },
  }
}

;(globalThis as unknown as { lab: unknown }).lab = async () => {
  const session = await open()
  await session.run(4, StallTask.PREPARE)
  await holdFlushes(true)
  const heldAt = now()
  const syncing = session.run(2, StallTask.SYNC)
  const killed = session.run(3, StallTask.SYNC).catch(() => undefined)
  await pause(500)
  const working = await session.run(4, StallTask.WORK)
  session.kill(3)
  const cold = session.run(5, StallTask.COLD)
  const flooding = session.run(6, StallTask.FLOOD)
  await pause(1000)
  const workingAgain = await Promise.race([session.run(4, StallTask.WORK), pause(HOLD_MS - (now() - heldAt)).then(() => "waited")])
  await pause(Math.max(0, HOLD_MS - (now() - heldAt)))
  await holdFlushes(false)
  const freedAt = now()
  const ended = await Promise.all([syncing, cold, flooding])
  void killed
  const last = await session.run(5, StallTask.SYNC)
  session.stop()
  const second = await open()
  const verified = await second.run(4, StallTask.VERIFY)
  second.stop()
  const [syncMs, coldMs, floodMs] = ended.map(({ at }) => at - freedAt)
  const waited = syncMs! > 0 && ended[0]!.errno === 0
  return { ok: waited && last.errno === 0 && ended[1]!.isWhole && verified.isWhole, heldMs: freedAt - heldAt, afterTheFlush: { syncMs, coldMs, floodMs }, working, workingAgain, verified }
}
