import { check } from "../shared/check.ts"
import { Head, Layout, layoutOf, Sizes } from "../shared/layout.ts"
import { LockTaken } from "../shared/lock.ts"
import { ReadMode, SharedStore } from "../shared/shared-store.ts"
import { OpenFlag, ROOT_INO } from "../store.ts"
import { patiently } from "./patiently.ts"
import { countRecords, RaceOrder, sizeOf } from "./race-worker.ts"

const SIZES: Sizes = { inodes: 2048, dentries: 4096, handles: 256, pages: 8192 }
const PAGE_OWNER = 1
type Result = Record<string, number | string>
interface Hand { worker: Worker; owner: number; done: Promise<Result>; ready: Promise<void> }

/** What runs now, so that a case that hangs can say how it stands. */
let races: Race[] = []

class Race {
  readonly at: Layout = layoutOf(SIZES)
  readonly memory = new SharedArrayBuffer(this.at.bytes)
  readonly gate = new Int32Array(new SharedArrayBuffer(8))
  readonly store: SharedStore
  readonly hands: Hand[] = []
  constructor(readonly mode: ReadMode) {
    SharedStore.format(this.memory, this.at, false)
    this.store = new SharedStore(this.memory, this.at, PAGE_OWNER)
    this.store.lock.mayPark = false
    races.push(this)
  }
  put(path: string, bytes: Uint8Array): void {
    const h = this.store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    this.store.write(h, bytes, 0)
    this.store.close(h)
  }
  start(role: string, rounds: number, owner = this.hands.length + 2, lock?: string): Hand {
    const worker = new Worker("/race-worker.js", { type: "module" })
    const ready = Promise.withResolvers<void>()
    const done = Promise.withResolvers<Result>()
    done.promise.catch(() => {})
    worker.onerror = (e) => (ready.reject(new Error(e.message)), done.reject(new Error(e.message)))
    worker.onmessage = (e: MessageEvent<{ ready?: true; result?: Result; error?: string }>) => {
      if (e.data.ready) ready.resolve()
      if (e.data.result) done.resolve({ role, ...e.data.result })
      if (e.data.error) done.reject(new Error(e.data.error))
    }
    const order: RaceOrder = { memory: this.memory, at: this.at, owner, role, me: owner, rounds, mode: this.mode, gate: this.gate.buffer as SharedArrayBuffer, ...(lock ? { lock } : {}) }
    worker.postMessage(order)
    const hand = { worker, owner, done: done.promise, ready: ready.promise }
    this.hands.push(hand)
    return hand
  }
  /** Who holds the lock, who waits and what is open, without taking the lock. */
  state(): string {
    const w = new Int32Array(this.memory)
    const words = Object.entries({ lock: Head.LOCK, names: Head.NAMES, undo: Head.UNDO, dying: Head.DYING, pagesLeft: Head.PAGES_LEFT })
    return words.map(([name, at]) => `${name} ${Atomics.load(w, at)}`).concat(`gate ${this.gate.join()}`).join(", ")
  }
  stop(): void {
    for (const h of this.hands) h.worker.terminate()
  }
  async go(writers: Hand[], readers: Hand[] = []): Promise<Result[]> {
    try {
      await Promise.all(this.hands.map((h) => h.ready))
      Atomics.store(this.gate, 0, 1)
      Atomics.notify(this.gate, 0)
      const wrote = await Promise.race([Promise.all(writers.map((h) => h.done)), ...readers.map((h) => h.done.then(() => new Promise<never>(() => {})))])
      Atomics.store(this.gate, 1, 1)
      const read = await Promise.all(readers.map((h) => h.done))
      const bad = await patiently(this.store, () => check(this.store))
      if (bad.length > 0) throw new Error(`broken state: ${bad.join("; ")}`)
      return wrote.concat(read)
    } finally {
      for (const h of this.hands) h.worker.terminate()
    }
  }
}

const cases: Record<string, (mode: ReadMode, scale: number) => Promise<unknown>> = {
  async append(mode, scale) {
    const race = new Race(mode)
    const rows = await race.go([1, 2, 3].map(() => race.start("append", 400 * scale)), [race.start("appendReader", 0)])
    const bytes = new Uint8Array(1 << 24)
    const n = race.store.read(race.store.open(ROOT_INO, "/log", OpenFlag.READ, 0), bytes, 0)
    const records = countRecords(new Int32Array(bytes.buffer, 0, n >> 2), n)
    if (records !== 1200 * scale) throw new Error(`${records} of ${1200 * scale} records`)
    return { records, rows }
  },
  async exclusive(mode, scale) {
    const race = new Race(mode)
    const rounds = Math.min(1500, 400 * scale)
    const rows = await race.go([1, 2, 3, 4].map(() => race.start("exclusive", rounds)))
    const won = rows.reduce((sum, row) => sum + (row.won as number), 0)
    if (won !== rounds) throw new Error(`${won} winners for ${rounds} names`)
    return { names: rounds, rows }
  },
  async rename(mode, scale) {
    const race = new Race(mode)
    race.put("/current", new Uint8Array(sizeOf(0)))
    return race.go([race.start("replace", 1500 * scale), race.start("replace", 1500 * scale)], [race.start("replaceReader", 0), race.start("replaceReader", 0)])
  },
  async overwrite(mode, scale) {
    const race = new Race(mode)
    race.put("/same", new Uint8Array(10_000))
    return race.go([race.start("overwrite", 3000 * scale), race.start("overwrite", 3000 * scale)], [race.start("overwriteReader", 0), race.start("overwriteReader", 0)])
  },
  async unlinkOpen(mode, scale) {
    const race = new Race(mode)
    return race.go([1, 2, 3, 4].map(() => race.start("unlinkOpen", 1000 * scale)))
  },
  async flock(mode, scale) {
    const race = new Race(mode)
    race.put("/counter", new Uint8Array(4))
    const rows = await race.go([1, 2, 3, 4].map(() => race.start("locked", 500 * scale)))
    const value = new Int32Array(1)
    race.store.read(race.store.open(ROOT_INO, "/counter", OpenFlag.READ, 0), new Uint8Array(value.buffer), 0)
    if (value[0] !== 2000 * scale) throw new Error(`counter ${value[0]}, want ${2000 * scale}`)
    return { counter: value[0], rows }
  },
  async readdir(mode, scale) {
    const race = new Race(mode)
    race.store.mkdir(ROOT_INO, "/dir", 0o755)
    for (let i = 0; i < 100; i++) race.put(`/dir/stay-${i}`, new Uint8Array(1))
    return race.go([race.start("churn", 3000 * scale), race.start("churn", 3000 * scale)], [race.start("lister", 0), race.start("lister", 0)])
  },
  async overflow(mode, scale) {
    const race = new Race(mode)
    return race.go([race.start("overflow", 60 * scale)])
  },
  kill: (mode, scale) => kills(mode, 8 * scale, false),
  retire: (mode, scale) => kills(mode, 15 * scale, true),
}

/**
 * Two Workers that stay and two that are killed at a random moment and replaced, again and again.
 * `retire` stops the Worker's changes under the lock first. Without it this is a Worker that dies by itself:
 * its Web Lock, which the browser frees when the Worker is gone, is the proof that it has stopped.
 */
async function kills(mode: ReadMode, count: number, retire: boolean): Promise<unknown> {
  const race = new Race(mode)
  for (const d of "abcd") race.store.mkdir(ROOT_INO, `/${d}`, 0o755)
  const stay = [race.start("storm", 0), race.start("storm", 0)]
  const w = new Int32Array(race.memory)
  const waits: number[] = []
  let midway = 0
  let words = 0
  let owner = 10
  const id = crypto.randomUUID()
  const begin = (): Hand => race.start("storm", 0, ++owner, `${id}-${owner}`)
  let doomed = [begin(), begin()]
  await Promise.all(race.hands.map((h) => h.ready))
  Atomics.store(race.gate, 0, 1)
  Atomics.notify(race.gate, 0)
  try {
    for (let i = 0; i < count; i++) {
      const victim = doomed.shift()!
      await victim.ready
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 20))
      const started = performance.now()
      if (retire) {
        await patiently(race.store, () => race.store.retire(victim.owner))
        waits.push(performance.now() - started)
        victim.worker.terminate()
      } else {
        victim.worker.terminate()
        await navigator.locks.request(`${id}-${victim.owner}`, () => {})
        waits.push(performance.now() - started)
        const undone = await recover(race.store, victim.owner)
        if (undone > 0) midway++
        words += undone
      }
      const bad = await patiently(race.store, () => check(race.store))
      if (bad.length > 0) throw new Error(`after kill ${i}: ${bad.join("; ")}`)
      doomed.push(begin())
    }
    await Promise.all(doomed.map((h) => h.ready))
    await new Promise((r) => setTimeout(r, 30))
    Atomics.store(race.gate, 1, 1)
    const rows = await Promise.all([...stay, ...doomed].map((h) => h.done))
    doomed = []
    const bad = await patiently(race.store, () => check(race.store))
    if (bad.length > 0) throw new Error(`at the end: ${bad.join("; ")}`)
    waits.sort((a, b) => a - b)
    return { kills: count, midway, words, recoveries: w[Head.RECOVERIES], waitMs: { p50: waits[waits.length >> 1], max: waits.at(-1) }, rows }
  } finally {
    for (const h of race.hands) h.worker.terminate()
  }
}

/** An ended Worker may have the lock, and then only this gives it back. */
async function recover(store: SharedStore, gone: number): Promise<number> {
  if (store.lock.holder !== gone) return patiently(store, () => store.recover(gone))
  try {
    return store.recover(gone)
  } catch (error) {
    if (!(error instanceof LockTaken)) throw error
    // Its change is undone. What it had open is closed now.
    await patiently(store, () => store.recover(gone))
    return 0
  }
}

const CASE_MS = 25_000
async function one(name: string, mode: ReadMode, scale: number): Promise<unknown> {
  const started = performance.now()
  const before = races
  const limit = Promise.withResolvers<never>()
  const timer = setTimeout(() => limit.reject(new Error(`still running after ${CASE_MS} ms: ${races.filter((r) => !before.includes(r)).map((r) => r.state()).join(" | ")}`)), CASE_MS)
  try {
    const result = await Promise.race([cases[name]!(mode, scale), limit.promise])
    return { ok: true, ms: Math.round(performance.now() - started), result }
  } catch (error) {
    return { ok: false, ms: Math.round(performance.now() - started), error: String((error as Error).message).slice(0, 900) }
  } finally {
    clearTimeout(timer)
  }
}

;(globalThis as unknown as { lab: unknown }).lab = async (arg: { only?: string[]; scale?: number; modes?: ReadMode[] }) => {
  const out: Record<string, unknown> = { isolated: crossOriginIsolated, cores: navigator.hardwareConcurrency }
  for (const name of arg.only ?? Object.keys(cases)) {
    // The two ways to read have nothing in common but the page, so they run side by side.
    const modes = arg.modes ?? [ReadMode.SEQUENCE, ReadMode.LOCK]
    const rows = await Promise.all(modes.map((mode) => one(name, mode, arg.scale ?? 1)))
    modes.forEach((mode, i) => (out[`${name} ${mode}`] = rows[i]))
    // What is known so far, should the page hang later.
    console.log(name, JSON.stringify(rows).slice(0, 300))
    for (const race of races) race.stop()
    races = []
  }
  return out
}
