import { Head, layoutOf } from "../shared/layout.ts"
import { Errno } from "../store.ts"
import { type FullOrder, FullTask } from "./full-worker.ts"

/**
 * What the program sees when the browser really has no room. `arg.isDiskFull` tells which kind: false when the quota
 * ends, which the file's growth shows, true when the disk below is full, which only a write shows. The runner then
 * makes room on the disk when `makeRoom` is called.
 */
const AT = layoutOf({ inodes: 4096, dentries: 8192, handles: 32, pages: 2048 })
const NAME = "full"
const ANSWER_MS = 60_000
declare function makeRoom(): Promise<void>

const hear = <T>(worker: Worker, key: string, message: unknown): Promise<T> =>
  new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error(`no "${key}" after ${ANSWER_MS} ms`)), ANSWER_MS)
    worker.addEventListener("error", (e) => reject(new Error(e.message)))
    worker.addEventListener("message", (e: MessageEvent<Record<string, unknown>>) => {
      if (e.data.error) reject(new Error(String(e.data.error)))
      else if (key in e.data) resolve((key === "ready" ? e.data : e.data[key]) as T)
    })
    worker.postMessage(message)
  })

interface Session { readonly fileBytes: number; run<T>(order: Pick<FullOrder, "task" | "made" | "removed">): Promise<T>; stop(): void }
async function open(refusals: Set<string>): Promise<Session> {
  const memory = new SharedArrayBuffer(AT.bytes)
  const disk = new Worker("/lab-disk-worker.js", { type: "module" })
  disk.addEventListener("message", (e: MessageEvent<{ refused?: string }>) => e.data.refused && refusals.add(e.data.refused))
  const { fileBytes } = await hear<{ fileBytes: number }>(disk, "ready", { memory, at: AT, name: NAME, reportsRefusals: true })
  const program = new Worker("/full-worker.js", { type: "module" })
  return {
    fileBytes,
    run: (order) => hear(program, "done", { memory, at: AT, owner: 2, ...order } satisfies FullOrder),
    stop() {
      program.terminate()
      disk.terminate()
      const w = new Int32Array(memory)
      Atomics.add(w, Head.DISK_WAKE, 1)
      Atomics.notify(w, Head.DISK_WAKE)
    },
  }
}

;(globalThis as unknown as { lab: unknown }).lab = async ({ isDiskFull = false }: { isDiskFull?: boolean }) => {
  const refusals = new Set<string>()
  const first = await open(refusals)
  const estimate = await navigator.storage.estimate()
  const filled = await first.run<{ made: number; errno: number; syncs: number[]; mkdir: number; wrong: number[] }>({ task: FullTask.FILL })
  const { made } = filled
  if (isDiskFull) await makeRoom()
  // Without help from outside, a program can only delete.
  const removed = isDiskFull ? 0 : made >> 1
  const after = await first.run<{ unlinks: number; put: number; sync: number; wrong: number[] }>({ task: FullTask.AFTER, made, removed })
  first.stop()
  const second = await open(refusals)
  const again = await second.run<{ wrong: number[] }>({ task: FullTask.VERIFY, made, removed })
  second.stop()
  // Chromium and Firefox refuse to let the file grow, so all that was accepted is saved. WebKit finds out when it writes.
  const wroteTooLate = isDiskFull && filled.syncs[0] !== 0
  const checks = {
    refusedAWrite: made > 0 && filled.errno === -Errno.NOSPC && filled.mkdir === -Errno.NOSPC,
    syncSaidTheTruth: filled.syncs.every((errno) => errno === (wroteTooLate ? -Errno.NOSPC : 0)),
    lostNothing: [filled, after, again].every(({ wrong }) => wrong.length === 0),
    wentOn: after.unlinks === 0 && after.put === 0 && after.sync === 0,
  }
  return { ok: Object.values(checks).every(Boolean), checks, refusals: Array.from(refusals), estimate: { quota: estimate.quota, usage: estimate.usage }, filled, after, again, fileMiB: second.fileBytes / 2 ** 20 }
}
