import { askLoadSpinning } from "../shared/disk-loop.ts"
import { check } from "../shared/check.ts"
import { Head, layoutOf, LOAD_NAMES } from "../shared/layout.ts"
import { SharedStore } from "../shared/shared-store.ts"
import { OpenFlag, ROOT_INO } from "../store.ts"
import { FILES } from "./crash-worker.ts"
import { patiently } from "./patiently.ts"

const AT = layoutOf({ inodes: 256, dentries: 512, handles: 32, pages: 2048 })
/** About two commits. So a new log is being made most of the time, and many kills hit one. */
const CHECKPOINT = 1 << 11

const ANSWER_MS = 20_000
const started = (worker: Worker, message: unknown, key: string): Promise<number> =>
  new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error(`no "${key}" from a Worker after ${ANSWER_MS} ms`)), ANSWER_MS)
    worker.onerror = (e) => reject(new Error(e.message))
    worker.onmessage = (e: MessageEvent<Record<string, unknown>>) => (e.data.error ? reject(new Error(String(e.data.error))) : key in e.data && resolve(Number(e.data[key])))
    worker.postMessage(message)
  })

/** A Worker that sleeps may not notice that it was stopped, and would keep the volume. */
function stop(disk: Worker, memory: SharedArrayBuffer): void {
  disk.terminate()
  Atomics.add(new Int32Array(memory), Head.DISK_WAKE, 1)
  Atomics.notify(new Int32Array(memory), Head.DISK_WAKE)
}

interface Mounted { memory: SharedArrayBuffer; disk: Worker; mountMs: number; openMs: number; count: number }
async function mount(name: string): Promise<Mounted> {
  const memory = new SharedArrayBuffer(AT.bytes)
  const disk = new Worker("/lab-disk-worker.js", { type: "module" })
  const asked = performance.now()
  const mountMs = await started(disk, { memory, at: AT, name, checkpointAt: CHECKPOINT }, "ready")
  // Mostly the wait until the last disk Worker, which was told to stop, has let go of its files.
  const openMs = performance.now() - asked - mountMs
  return { memory, disk, mountMs, openMs, count: await verify(memory) }
}

/** The change number the volume shows. A throw when it is not exactly what one moment looked like. */
async function verify(memory: SharedArrayBuffer): Promise<number> {
  // The disk Worker answers this page's loads. A page may not stop in Atomics.wait, so it asks and looks.
  const store = new SharedStore(memory, AT, 3)
  store.lock.mayPark = false
  store.loader = {
    load: (ino, first, count) => askLoadSpinning(store.w, store.owner, ino, first, count),
    names: (directory) => askLoadSpinning(store.w, store.owner, directory, LOAD_NAMES, 0),
  }
  return patiently(store, () => countIn(store))
}
function countIn(store: SharedStore): number {
  const bad = check(store)
  if (bad.length > 0) throw new Error(`mounted state is broken: ${bad.join("; ")}`)
  const read = (path: string): Int32Array | undefined => {
    const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
    if (h < 0) return undefined
    const bytes = new Uint8Array(store.size(h))
    store.read(h, bytes, 0)
    store.close(h)
    return new Int32Array(bytes.buffer, 0, bytes.length >> 2)
  }
  const count = read("/count")?.[0] ?? 0
  for (let i = Math.max(1, count - FILES + 1); i <= count; i++) {
    const words = read(`/cur-${i % FILES}`)
    // The change after `count` may have replaced its file already: the count comes second.
    const next = i + FILES === count + 1
    const found = words?.[0]
    if (found !== i && !(next && found === count + 1)) throw new Error(`count ${count}: file ${i % FILES} holds ${found}, not ${i}`)
    if (words!.length !== 1 + ((found! * 977) % 6000) || words!.some((w) => w !== found)) throw new Error(`file of change ${found} is not whole`)
  }
  return count
}

;(globalThis as unknown as { lab: unknown }).lab = async (arg: { rounds?: number; name?: string; part?: string; budgetMs?: number }) => {
  const name = arg.name ?? "crash"
  if (arg.part === "verify") return verifyAfterKill(name)
  const rows: unknown[] = []
  const progress = { lastSynced: 0, lostMost: 0 }
  const failed = await rounds(name, arg.rounds ?? 25, arg.budgetMs ?? 60_000, rows, progress).then(() => undefined, (error: Error) => error.message)
  return { ok: failed === undefined, failed, rounds: rows.length, ...progress, rows }
}

async function rounds(name: string, count: number, budgetMs: number, rows: unknown[], progress: { lastSynced: number; lostMost: number }): Promise<void> {
  let { lastSynced, lostMost } = progress
  const end = performance.now() + budgetMs
  for (let i = 0; i < count && performance.now() < end; i++) {
    const volume = await mount(name)
    if (volume.count < lastSynced) throw new Error(`round ${i}: count ${volume.count} is older than synced ${lastSynced}`)
    const synced = new Int32Array(new SharedArrayBuffer(8))
    const syncEvery = i % 3 === 0 ? 0 : 1 + (i % 7) * 5
    const writer = new Worker("/crash-worker.js", { type: "module" })
    const failed = new Promise<never>((_, reject) => (writer.onerror = (e) => reject(new Error(`writer: ${e.message}`))))
    await Promise.race([started(writer, { memory: volume.memory, at: AT, from: volume.count + 1, synced: synced.buffer, syncEvery }, "started"), failed])
    await new Promise((r) => setTimeout(r, 30 + Math.random() * 250))
    // Everything at once, in whatever state it is: the log is all that is left.
    stop(volume.disk, volume.memory)
    const reached = Atomics.load(synced, 1)
    writer.terminate()
    lastSynced = Math.max(volume.count, Atomics.load(synced, 0))
    const w = new Int32Array(volume.memory)
    rows.push({ mountMs: volume.mountMs, openMs: volume.openMs, from: volume.count, reached, synced: lastSynced, commits: w[Head.COMMITS], newLogs: w[Head.CHECKPOINTS] })
    lostMost = Math.max(lostMost, reached - lastSynced)
    Object.assign(progress, { lastSynced, lostMost })
    console.log(`round ${i} at ${Math.round(performance.now())} ms: open ${Math.round(volume.openMs)}, count ${volume.count}`)
  }
  const last = await mount(name)
  stop(last.disk, last.memory)
  if (last.count < lastSynced) throw new Error(`at the end: ${last.count} is older than synced ${lastSynced}`)
}

async function verifyAfterKill(name: string): Promise<unknown> {
  const volume = await mount(name)
  stop(volume.disk, volume.memory)
  return { count: volume.count, mountMs: volume.mountMs }
}

/** For a kill of the whole browser: start writing and return. The caller reads `progress()` until it kills. */
Object.assign(globalThis, {
  async begin(name: string) {
    const volume = await mount(name)
    const synced = new Int32Array(new SharedArrayBuffer(8))
    Object.assign(globalThis, { progress: () => [Atomics.load(synced, 0), Atomics.load(synced, 1)] })
    const writer = new Worker("/crash-worker.js", { type: "module" })
    await started(writer, { memory: volume.memory, at: AT, from: volume.count + 1, synced: synced.buffer, syncEvery: 7 }, "started")
    return volume.count
  },
})
