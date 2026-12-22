import { Head, LAB_SIZES, layoutOf, type Sizes } from "../shared/layout.ts"
import { type Shape, Task, type VolumeOrder } from "./volume-worker.ts"

const MIB = 1 << 20
/** Volumes of one size each in a different shape. The table of the small one fits 50,000 files. */
const SHAPES: Record<string, { shape: Shape; sizes: Sizes }> = {
  "64 MiB in files of 1 MiB": { shape: { count: 64, words: MIB / 4, perDirectory: 64 }, sizes: LAB_SIZES },
  // WebKit gives a site 1,000 MiB on Linux.
  "768 MiB in files of 1 MiB": { shape: { count: 768, words: MIB / 4, perDirectory: 64 }, sizes: LAB_SIZES },
  "1 GiB in files of 1 MiB": { shape: { count: 1024, words: MIB / 4, perDirectory: 64 }, sizes: LAB_SIZES },
  "50,000 files of 2 KiB": { shape: { count: 50_000, words: 512, perDirectory: 500 }, sizes: { inodes: 65_536, dentries: 65_536, handles: 1024, pages: 4096 } },
}

const ask = <T>(worker: Worker, message: unknown, key: string): Promise<T> =>
  new Promise((resolve, reject) => {
    worker.onerror = (e) => reject(new Error(e.message))
    worker.onmessage = (e: MessageEvent<Record<string, unknown>>) => {
      if (e.data.error) reject(new Error(String(e.data.error)))
      else if (key in e.data) resolve((key === "ready" ? e.data : e.data[key]) as T)
    }
    worker.postMessage(message)
  })

interface Session { readonly mount: Record<string, number>; run(task: VolumeOrder["task"], owner: number, round: number): Promise<object>; stop(): void; readonly words: Int32Array; readonly flag: Int32Array; readonly sharedMiB: number }
async function open(name: string, shape: Shape, sizes: Sizes, checkpointAt?: number): Promise<Session> {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const flag = new Int32Array(new SharedArrayBuffer(4))
  const disk = new Worker("/lab-disk-worker.js", { type: "module" })
  const programs = new Map<number, Worker>()
  const mount = await ask<Record<string, number>>(disk, { memory, at, name, checkpointAt }, "ready")
  return {
    mount, flag, words: new Int32Array(memory), sharedMiB: at.bytes / MIB,
    run(task, owner, round) {
      const worker = programs.get(owner) ?? new Worker("/volume-worker.js", { type: "module" })
      programs.set(owner, worker)
      return ask<object>(worker, { task, memory, at, owner, shape, round, stop: flag.buffer as SharedArrayBuffer, askedAt: performance.timeOrigin + performance.now() } satisfies VolumeOrder, "ok")
    },
    stop() {
      for (const worker of programs.values()) worker.terminate()
      disk.terminate()
      // A Worker that sleeps may not notice that it was stopped.
      Atomics.add(new Int32Array(memory), Head.DISK_WAKE, 1)
      Atomics.notify(new Int32Array(memory), Head.DISK_WAKE)
    },
  }
}

const Programs = { MAIN: 2, PULSE: 4 } as const
/** What the disk Worker counted. Words that older code does not have come out as 0. */
function counted(w: Int32Array): object {
  const h = Head as unknown as Record<string, number | undefined>
  const at = (name: string): number => (name in h ? w[h[name]!]! : 0)
  return { commits: at("COMMITS"), newLogs: at("CHECKPOINTS"), newLogMs: at("CHECKPOINT_US") / 1000, newLogMiB: at("CHECKPOINT_BYTES") / MIB, lockHeldMs: at("LOCK_US") / 1000, lockHeldMostMs: at("LOCK_MAX_US") / 1000, writeMs: at("WRITE_US") / 1000, flushMs: at("FLUSH_US") / 1000, longestFlushMs: at("FLUSH_MAX_US") / 1000, pagesIn: at("PAGES_IN"), pagesOut: at("PAGES_OUT") }
}

/** Fill, overwrite, sync small changes, then mount again and read everything back. */
async function volume(name: string, { shape, sizes }: { shape: Shape; sizes: Sizes }, checkpointAt: number | undefined, note: (part: object) => void): Promise<void> {
  const file = `volume-${shape.count}`
  const first = await open(file, shape, sizes, checkpointAt)
  try {
    for (const round of [1, 2]) {
      const [filled, pulse] = await both(first, round)
      note({ [`${name}, round ${round}`]: { filled, pulse, disk: counted(first.words) } })
    }
    note({ [`${name}, syncs`]: await first.run(Task.SYNCS, Programs.MAIN, 2), sharedMiB: first.sharedMiB })
  } finally {
    first.stop()
  }
  const second = await open(file, shape, sizes, checkpointAt)
  try {
    note({ [`${name}, mounted again`]: { ...second.mount, checked: await second.run(Task.VERIFY, Programs.MAIN, 2) } })
  } finally {
    second.stop()
  }
}
/** One program fills the volume while another makes small changes. */
async function both(session: Session, round: number): Promise<[object, object]> {
  Atomics.store(session.flag, 0, 0)
  const pulse = session.run(Task.PULSE, Programs.PULSE, round)
  const filled = await session.run(Task.FILL, Programs.MAIN, round)
  Atomics.store(session.flag, 0, 1)
  return [filled, await pulse]
}

;(globalThis as unknown as { lab: unknown }).lab = async (arg: { shapes?: string[]; checkpointAt?: number }) => {
  const out: Record<string, unknown> = { isolated: crossOriginIsolated }
  const wanted = Object.entries(SHAPES).filter(([name]) => (arg.shapes ?? ["64 MiB"]).some((part) => name.startsWith(part)))
  for (const [name, shape] of wanted) {
    await volume(name, shape, arg.checkpointAt, (part) => Object.assign(out, part)).catch((error: Error) => Object.assign(out, { [name]: { ok: false, error: error.message.slice(0, 1200) } }))
  }
  return out
}
