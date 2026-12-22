import { type DuringOrder, FileUse, Role } from "./during-worker.ts"

/** Reads by a second Worker while the first is idle, and while it writes 1 MiB and flushes again and again. */
const ask = <T>(worker: Worker, order: DuringOrder, key: string): Promise<T> =>
  new Promise((resolve, reject) => {
    worker.onerror = (e) => reject(new Error(e.message))
    worker.addEventListener("message", (e: MessageEvent<Record<string, T>>) => {
      if (e.data.error) reject(new Error(String(e.data.error)))
      else if (key in e.data) resolve(e.data[key]!)
    })
    worker.postMessage(order)
  })

;(globalThis as unknown as { lab: unknown }).lab = async ({ ms = 5000 }: { ms?: number }) => {
  const shared = new SharedArrayBuffer(16)
  const words = new Int32Array(shared)
  const name = "during"
  const writer = new Worker("/during-worker.js", { type: "module" })
  const ready = ask<boolean>(writer, { role: Role.WRITER, name, shared }, "ready")
  const flushes = new Promise((resolve) => writer.addEventListener("message", (e: MessageEvent<{ ok?: object }>) => e.data.ok && resolve(e.data.ok)))
  await ready
  const out: Record<string, unknown> = {}
  for (const use of [FileUse.FRESH, FileUse.KEPT]) for (const isBusy of [false, true]) {
    Atomics.store(words, 1, isBusy ? 1 : 0)
    const reader = new Worker("/during-worker.js", { type: "module" })
    out[`${use} File, writer ${isBusy ? "busy" : "idle"}`] = await ask(reader, { role: Role.READER, name, shared, use, ms }, "ok")
    reader.terminate()
  }
  Atomics.store(words, 2, 1)
  out.writer = await flushes
  writer.terminate()
  return out
}
