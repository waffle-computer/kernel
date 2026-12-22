/// <reference lib="webworker" />
import { perCall, summary, Summary } from "./stats.ts"

interface Handle { write(b: Uint8Array, o: { at: number }): number; read(b: Uint8Array, o: { at: number }): number; flush(): void; truncate(n: number): void; getSize(): number; close(): void }
type OpenHandle = (options?: { mode: string }) => Promise<Handle>
const open = (file: FileSystemFileHandle, mode?: string): Promise<Handle> =>
  (file as unknown as { createSyncAccessHandle: OpenHandle }).createSyncAccessHandle(mode ? { mode } : undefined)

const KIB = 1024
const ms = (run: () => void): number => {
  const t = performance.now()
  run()
  return performance.now() - t
}
const payload = (size: number): Uint8Array => {
  const b = new Uint8Array(size)
  for (let i = 0; i < size; i += 64) b[i] = i + (Math.random() * 256)
  return b
}

async function modes(dir: FileSystemDirectoryHandle): Promise<Record<string, string>> {
  const file = await dir.getFileHandle("modes", { create: true })
  const out: Record<string, string> = {}
  for (const mode of ["readwrite", "read-only", "readwrite-unsafe"]) {
    const held: Handle[] = []
    try {
      held.push(await open(file, mode))
      held.push(await open(file, mode))
      out[mode] = "two at once"
    } catch (error) {
      out[mode] = `${held.length} open, then ${(error as Error).name}`
    }
    for (const h of held) h.close()
  }
  return out
}

async function run(): Promise<unknown> {
  const root = await navigator.storage.getDirectory()
  const dir = await root.getDirectoryHandle(`lab-${Date.now()}`, { create: true })
  const result: Record<string, Summary | unknown> = { modes: await modes(dir) }
  const created: number[] = []
  for (let i = 0; i < 20; i++) {
    const t = performance.now()
    const h = await open(await dir.getFileHandle(`c${i}`, { create: true }))
    created.push(performance.now() - t)
    h.close()
  }
  result.createAndOpenMs = summary(created)
  // The case of Firefox bug 2072928: one small file, from nothing to nothing.
  const steps: Record<string, number[]> = { create: [], open: [], write: [], flush: [], close: [], remove: [], total: [] }
  const bytes = payload(100)
  for (let i = 0; i < 25; i++) {
    const t0 = performance.now()
    const file = await dir.getFileHandle(`s${i}`, { create: true })
    const t1 = performance.now()
    const h = await open(file)
    const t2 = performance.now()
    h.write(bytes, { at: 0 })
    const t3 = performance.now()
    h.close()
    const t4 = performance.now()
    await dir.removeEntry(`s${i}`)
    const t5 = performance.now()
    steps.create!.push(t1 - t0)
    steps.open!.push(t2 - t1)
    steps.write!.push(t3 - t2)
    steps.close!.push(t4 - t3)
    steps.remove!.push(t5 - t4)
    steps.total!.push(t5 - t0)
  }
  delete steps.flush
  result["one small file, created to deleted (ms)"] = Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, summary(v)]))

  const a = await open(await dir.getFileHandle("log", { create: true }))
  const meta = await open(await dir.getFileHandle("meta", { create: true }))
  meta.write(new Uint8Array(8192), { at: 0 })
  meta.flush()
  let at = 0
  for (const [name, size, batches, count] of [["4KiB", 4 * KIB, 10, 100], ["64KiB", 64 * KIB, 10, 10], ["1MiB", 1024 * KIB, 10, 2]] as const) {
    const data = payload(size)
    const times: number[] = []
    for (let b = 0; b < batches; b++) times.push(perCall(count, () => { a.write(data, { at }); at += size }))
    a.flush()
    result[`write ${name} (ms per call)`] = summary(times)
    const flushes: number[] = []
    for (let i = 0; i < 25; i++) {
      a.write(data, { at })
      at += size
      flushes.push(ms(() => a.flush()))
    }
    result[`flush after ${name} (ms)`] = summary(flushes)
  }
  const idle: number[] = []
  for (let i = 0; i < 10; i++) idle.push(perCall(20, () => a.flush()))
  result["flush with nothing new (ms)"] = summary(idle)
  const tiny = payload(100)
  const tinyWrites: number[] = []
  for (let b = 0; b < 10; b++) tinyWrites.push(perCall(100, () => { a.write(tiny, { at }); at += 100 }))
  result["write 100 bytes (ms per call)"] = summary(tinyWrites)
  a.flush()
  at = Math.ceil(at / 4096) * 4096
  const small = new Uint8Array(4 * KIB)
  const reads: number[] = []
  for (let b = 0; b < 10; b++) reads.push(perCall(100, () => a.read(small, { at: Math.floor(Math.random() * (at / 4096 - 1)) * 4096 })))
  result["read 4KiB (ms per call)"] = summary(reads)
  const big = new Uint8Array(1024 * KIB)
  const bigReads: number[] = []
  for (let b = 0; b < 10; b++) bigReads.push(perCall(2, (i) => a.read(big, { at: i * 1024 * KIB })))
  result["read 1MiB (ms per call)"] = summary(bigReads)

  // One commit of the copied tree, 1.1 MiB in 200 files: as today, and as one log batch.
  const tree = payload(1_107_387 + 60 * KIB)
  const slot = payload(4 * KIB)
  const two: number[] = []
  const one: number[] = []
  for (let i = 0; i < 25; i++) {
    two.push(ms(() => {
      a.write(tree.subarray(0, 1024 * KIB), { at })
      a.write(tree.subarray(1024 * KIB), { at: at + 1024 * KIB })
      a.flush()
      meta.write(slot, { at: (i & 1) * 4096 })
      meta.flush()
    }))
    at += tree.length
    one.push(ms(() => {
      a.write(tree, { at })
      a.flush()
    }))
    at += tree.length
  }
  result["commit 1.1MiB, two files and two flushes (ms)"] = summary(two)
  result["commit 1.1MiB, one write and one flush (ms)"] = summary(one)
  const smallTwo: number[] = []
  const smallOne: number[] = []
  for (let i = 0; i < 40; i++) {
    smallTwo.push(ms(() => {
      a.write(slot, { at })
      a.write(slot, { at: at + 4096 })
      a.flush()
      meta.write(slot, { at: (i & 1) * 4096 })
      meta.flush()
    }))
    at += 8192
    smallOne.push(ms(() => {
      a.write(slot, { at })
      a.flush()
    }))
    at += 4096
  }
  result["commit of one small change, two flushes (ms)"] = summary(smallTwo)
  result["commit of one small change, one flush (ms)"] = summary(smallOne)
  // The same append inside space the file already has: the size on disk does not change.
  a.truncate(at + 4096 * 200)
  a.flush()
  const inPlace: number[] = []
  for (let i = 0; i < 40; i++) {
    inPlace.push(ms(() => {
      a.write(slot, { at })
      a.flush()
    }))
    at += 4096
  }
  result["commit of one small change, one flush, space already there (ms)"] = summary(inPlace)
  a.close()
  meta.close()
  await root.removeEntry(dir.name, { recursive: true })
  return result
}
run().then((r) => postMessage({ ok: r }), (e: unknown) => postMessage({ error: String((e as Error).stack ?? e) }))
