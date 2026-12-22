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
/** Samples until `most` are taken or `budget` ms are over, but at least five. */
function sample(most: number, budget: number, one: () => number): number[] {
  const out: number[] = []
  const end = performance.now() + budget
  while (out.length < most && (out.length < 5 || performance.now() < end)) out.push(one())
  return out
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

/** `share` picks half of the cases, so that each run stays under a minute on a busy disk. */
async function run(share: string, budget: number): Promise<unknown> {
  const root = await navigator.storage.getDirectory()
  const dir = await root.getDirectoryHandle(`lab-${Date.now()}`, { create: true })
  const result: Record<string, Summary | unknown> = {}
  const done = (name: string, value: unknown): void => {
    result[name] = value
    postMessage({ partial: result })
  }
  if (share === "files") await fileCosts(dir, done)
  else if (share === "places") await placeCosts(dir, done, budget)
  else await commitCosts(dir, done, budget)
  await root.removeEntry(dir.name, { recursive: true })
  return result
}

async function fileCosts(dir: FileSystemDirectoryHandle, done: (name: string, value: unknown) => void): Promise<void> {
  done("modes", await modes(dir))
  const created: number[] = []
  const end = performance.now() + 8000
  for (let i = 0; i < 20 && (i < 5 || performance.now() < end); i++) {
    const t = performance.now()
    const h = await open(await dir.getFileHandle(`c${i}`, { create: true }))
    created.push(performance.now() - t)
    h.close()
  }
  done("create and open (ms)", summary(created))
  // The case of Firefox bug 2072928: one small file, from nothing to nothing.
  const steps: Record<string, number[]> = { create: [], open: [], write: [], close: [], remove: [], total: [] }
  const bytes = payload(100)
  const last = performance.now() + 12_000
  for (let i = 0; i < 25 && (i < 5 || performance.now() < last); i++) {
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
  done("one small file, created to deleted (ms)", Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, summary(v)])))
  const a = await open(await dir.getFileHandle("log", { create: true }))
  let at = 0
  for (const [name, size, batches, count] of [["100 bytes", 100, 15, 200], ["4 KiB", 4 * KIB, 15, 100], ["64 KiB", 64 * KIB, 15, 10], ["1 MiB", 1024 * KIB, 15, 2]] as const) {
    const data = payload(size)
    done(`write ${name} (ms per call)`, summary(sample(batches, 4000, () => perCall(count, () => { a.write(data, { at }); at += size }))))
  }
  const small = new Uint8Array(4 * KIB)
  const pages = Math.floor(at / 4096) - 1
  done("read 4 KiB (ms per call)", summary(sample(15, 4000, () => perCall(200, () => a.read(small, { at: Math.floor(Math.random() * pages) * 4096 })))))
  const big = new Uint8Array(1024 * KIB)
  done("read 1 MiB (ms per call)", summary(sample(15, 4000, () => perCall(4, (i) => a.read(big, { at: i * 1024 * KIB })))))
  a.close()
}

async function commitCosts(dir: FileSystemDirectoryHandle, done: (name: string, value: unknown) => void, budget: number): Promise<void> {
  const a = await open(await dir.getFileHandle("log", { create: true }))
  const meta = await open(await dir.getFileHandle("meta", { create: true }))
  meta.write(new Uint8Array(8192), { at: 0 })
  meta.flush()
  let at = 0
  const append = (data: Uint8Array): void => {
    a.write(data, { at })
    at += data.length
  }
  const slot = payload(4 * KIB)
  const tree = payload(1_107_387 + 60 * KIB)
  let turn = 0
  const publish = (): void => {
    meta.write(slot, { at: (turn++ & 1) * 4096 })
    meta.flush()
  }
  // Taken in turns, so a busy moment of the disk falls on all of them.
  const cases: Record<string, () => number> = {
    "commit one small change, two files and two flushes (ms)": () => ms(() => { append(slot); append(slot); a.flush(); publish() }),
    "commit one small change, one flush (ms)": () => ms(() => { append(slot); a.flush() }),
    "commit 1.1 MiB, two files and two flushes (ms)": () => ms(() => { append(tree); a.flush(); publish() }),
    "commit 1.1 MiB, one flush (ms)": () => ms(() => { append(tree); a.flush() }),
    "  of which the write": () => { const t = ms(() => append(tree)); a.flush(); return t },
    "flush with nothing new (ms)": () => perCall(5, () => a.flush()),
  }
  const times = Object.fromEntries(Object.keys(cases).map((name) => [name, [] as number[]]))
  const end = performance.now() + budget
  for (let i = 0; i < 40 && (i < 5 || performance.now() < end); i++) for (const name of Object.keys(cases)) times[name]!.push(cases[name]!())
  for (const name of Object.keys(cases)) done(name, summary(times[name]!))
  // Space the file already has: its size on disk does not change.
  a.truncate(at + 4096 * 200)
  a.flush()
  done("commit one small change, one flush, space already there (ms)", summary(sample(40, budget / 4, () => ms(() => { append(slot); a.flush() }))))
  a.close()
  meta.close()
}
/**
 * Where a small change should go: all of it at the end of the log, or its 4 KiB block to any place of the same file
 * and only a note to the log. One flush covers both, because they are one file. Beside them, the usual two flushes.
 */
async function placeCosts(dir: FileSystemDirectoryHandle, done: (name: string, value: unknown) => void, budget: number): Promise<void> {
  const one = await open(await dir.getFileHandle("volume", { create: true }))
  const other = await open(await dir.getFileHandle("other", { create: true }))
  const BLOCKS = 16_384
  const mebibyte = payload(1024 * KIB)
  for (const file of [one, other]) {
    for (let i = 0; i < 64; i++) file.write(mebibyte, { at: i * mebibyte.length })
    file.flush()
  }
  const LOG = BLOCKS * 4096
  let end = LOG
  const note = payload(304)
  const long = payload(1328)
  const block = payload(4 * KIB)
  const both = payload(4 * KIB + 304)
  const log = (data: Uint8Array): void => {
    one.write(data, { at: end })
    end += data.length
  }
  const place = (size: number): number => Math.floor(Math.random() * (BLOCKS - size / 4096)) * 4096
  const cases: Record<string, () => void> = {
    "4 KiB, all in the log, one flush": () => { log(both); one.flush() },
    "4 KiB in its place, note in the log, one flush": () => { one.write(block, { at: place(4096) }); log(note); one.flush() },
    "4 KiB in its place, flush, note in the log, flush": () => { one.write(block, { at: place(4096) }); one.flush(); log(note); one.flush() },
    "4 KiB in another file, flush, note in the log, flush": () => { other.write(block, { at: place(4096) }); other.flush(); log(note); one.flush() },
    "1 MiB in its place, note in the log, one flush": () => { one.write(mebibyte, { at: place(mebibyte.length) }); log(long); one.flush() },
    "1 MiB in its place, flush, note in the log, flush": () => { one.write(mebibyte, { at: place(mebibyte.length) }); one.flush(); log(long); one.flush() },
  }
  const times = Object.fromEntries(Object.keys(cases).map((name) => [name, [] as number[]]))
  const until = performance.now() + budget
  // Taken in turns, so a busy moment of the disk falls on all of them.
  for (let i = 0; i < 200 && (i < 5 || performance.now() < until); i++) for (const name of Object.keys(cases)) times[name]!.push(ms(cases[name]!))
  for (const name of Object.keys(cases)) done(`${name} (ms)`, summary(times[name]!))
  one.close()
  other.close()
}
addEventListener("message", (e: MessageEvent<{ share: string; budget: number }>) => {
  run(e.data.share, e.data.budget).then((r) => postMessage({ ok: r }), (error: unknown) => postMessage({ error: String((error as Error).stack ?? error) }))
})
