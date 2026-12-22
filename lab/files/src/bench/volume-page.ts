import { Head, LAB_SIZES, layoutOf } from "../shared/layout.ts"
import type { VolumeOrder } from "./volume-worker.ts"

const talk = <T>(worker: Worker, message: unknown, key: string): Promise<T> =>
  new Promise((resolve, reject) => {
    worker.onerror = (e) => reject(new Error(e.message))
    worker.onmessage = (e: MessageEvent<Record<string, unknown>>) => {
      if (e.data.error) reject(new Error(String(e.data.error)))
      else if (key in e.data) resolve(e.data[key] as T)
    }
    worker.postMessage(message)
  })

/** What a volume that is larger than the cache costs: writing it over until the log moves to a new file, then mounting it again. */
async function volume(files: number): Promise<unknown> {
  const at = layoutOf(LAB_SIZES)
  const name = `volume-${files}`
  const session = async (rounds: number, expected: number): Promise<Record<string, unknown>> => {
    const memory = new SharedArrayBuffer(at.bytes)
    const disk = new Worker("/lab-disk-worker.js", { type: "module" })
    const program = new Worker("/volume-worker.js", { type: "module" })
    try {
      const mountMs = await talk<number>(disk, { memory, at, name }, "ready")
      const result = await talk<object>(program, { memory, at, owner: 2, files, rounds, expected } satisfies VolumeOrder, "ok")
      const w = new Int32Array(memory)
      const n = w[Head.CHECKPOINTS]!
      return { mountMs, ...result, commits: w[Head.COMMITS], checkpoints: n, checkpointMs: n && w[Head.CHECKPOINT_US]! / n / 1000, checkpointMiB: n && w[Head.CHECKPOINT_BYTES]! / n / 2 ** 20 }
    } finally {
      program.terminate()
      disk.terminate()
    }
  }
  const written = await session(3, 3)
  return { written, mounted: await session(0, 3) }
}

;(globalThis as unknown as { lab: unknown }).lab = async (arg: { files?: number[] }) => {
  const out: Record<string, unknown> = { isolated: crossOriginIsolated }
  for (const files of arg.files ?? [8, 64]) out[`${files} MiB`] = await volume(files).catch((error: Error) => ({ error: error.message.slice(0, 800) }))
  return out
}
