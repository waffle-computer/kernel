/// <reference lib="webworker" />
import { askLoad } from "../shared/disk-loop.ts"
import { type Layout, LOAD_NAMES } from "../shared/layout.ts"
import { SharedStore } from "../shared/shared-store.ts"
import { OpenFlag, ROOT_INO } from "../store.ts"
import { must } from "../tree-input.ts"
import { summary } from "./stats.ts"

/** The files of a volume: `count` of them, `words` long, `perDirectory` in each directory. */
export interface Shape { count: number; words: number; perDirectory: number }
export const Task = { FILL: "fill", PULSE: "pulse", SYNCS: "syncs", VERIFY: "verify" } as const
export interface VolumeOrder {
  task: (typeof Task)[keyof typeof Task]
  memory: SharedArrayBuffer
  at: Layout
  owner: number
  shape: Shape
  /** The round that wrote what is there. */
  round: number
  stop: SharedArrayBuffer
  /** When the page asked, on the clock that all Workers share. */
  askedAt: number
}

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const pathOf = (shape: Shape, file: number): string => `/d${Math.floor(file / shape.perDirectory)}/f${file}`
/** Each file's words follow from its number and the round that wrote it. */
function fill(words: Int32Array, file: number, round: number): void {
  const seed = Math.imul(file + 1, 0x9e3779b1) ^ round
  for (let i = 0; i < words.length; i++) words[i] = Math.imul(i ^ seed, 0x85ebca77)
}

function fillVolume(store: SharedStore, { shape, round }: VolumeOrder): unknown {
  const words = new Int32Array(shape.words)
  const bytes = new Uint8Array(words.buffer)
  const waits: number[] = []
  const started = performance.now()
  for (let file = 0; file < shape.count; file++) {
    if (round === 1 && file % shape.perDirectory === 0) must(store.mkdir(ROOT_INO, `/d${file / shape.perDirectory}`, 0o755), "mkdir")
    fill(words, file, round)
    const t = performance.now()
    const h = must(store.open(ROOT_INO, pathOf(shape, file), NEW, 0o644), "open")
    if (must(store.write(h, bytes, 0), "write") !== bytes.length) throw new Error("short write")
    store.close(h)
    waits.push(performance.now() - t)
  }
  const t = performance.now()
  must(store.sync(), "sync")
  return { fillMs: performance.now() - started, lastSyncMs: performance.now() - t, writeOneFileMs: summary(waits) }
}

/** What this Worker has asked the disk Worker for. */
const asked = { loads: 0, syncs: 0 }

/** A wait for a commit may have fetched a page too, so that comes first. */
function causeOf({ loads, syncs }: { loads: number; syncs: number }): "load" | "sync" | "neither" {
  if (syncs > 0) return "sync"
  return loads > 0 ? "load" : "neither"
}

/** A second program that changes something small five thousand times a second, and notes how long each change took. */
function pulse(store: SharedStore, { stop, askedAt }: VolumeOrder): unknown {
  const ended = new Int32Array(stop)
  const nap = new Int32Array(new SharedArrayBuffer(4))
  const heardMs = performance.timeOrigin + performance.now() - askedAt
  const h = must(store.open(ROOT_INO, "/pulse", NEW, 0o644), "open")
  // How long the order took to get here, and from the order to the first change.
  const startMs = [heardMs, performance.timeOrigin + performance.now() - askedAt]
  const bytes = new Uint8Array(100)
  const waits: number[] = []
  const long: { ms: number; kind: number; loads: number; syncs: number; parks: number }[] = []
  const kinds = [
    (i: number) => store.write(h, bytes, (i * 100) % 40_000),
    (i: number) => store.utimes(h, undefined, BigInt(i)),
    () => store.close(must(store.open(ROOT_INO, "/pulse-new", NEW, 0o644), "open")),
    () => store.unlink(ROOT_INO, "/pulse-new"),
  ]
  for (let i = 0; Atomics.load(ended, 0) === 0; i++) {
    const before = { loads: asked.loads, syncs: asked.syncs, parks: store.lock.parks }
    const t = performance.now()
    must(kinds[i % kinds.length]!(i), "a small change")
    const ms = performance.now() - t
    waits.push(ms)
    if (ms > 1) long.push({ ms, kind: i % kinds.length, loads: asked.loads - before.loads, syncs: asked.syncs - before.syncs, parks: store.lock.parks - before.parks })
    Atomics.wait(nap, 0, 0, 0.2)
  }
  store.close(h)
  const longest = waits.toSorted((a, b) => b - a).slice(0, 8)
  const causes = { load: 0, sync: 0, neither: 0 }
  for (const wait of long) causes[causeOf(wait)]++
  return { changeMs: summary(waits), longest, overOneMs: long.length, causes, startMs, long: long.toSorted((a, b) => b.ms - a.ms).slice(0, 200) }
}

function syncs(store: SharedStore, { shape }: VolumeOrder): unknown {
  const changes: number[] = []
  const times: number[] = []
  // The words that are there already, so that `verify` still finds what `fill` wrote.
  const same = new Uint8Array(100)
  for (let i = 0; i < 60; i++) {
    const file = (i * 7919) % shape.count
    const t0 = performance.now()
    const h = must(store.open(ROOT_INO, pathOf(shape, file), OpenFlag.READ | OpenFlag.WRITE, 0), "open")
    must(store.read(h, same, 200), "read")
    if (must(store.write(h, same, 200), "write") !== same.length) throw new Error("short write")
    const t1 = performance.now()
    must(store.sync(), "sync")
    times.push(performance.now() - t1)
    changes.push(t1 - t0)
    store.close(h)
  }
  return { changeOneFileMs: summary(changes), syncMs: summary(times) }
}

function verify(store: SharedStore, { shape, round }: VolumeOrder): unknown {
  const words = new Int32Array(shape.words)
  const want = new Int32Array(shape.words)
  const bytes = new Uint8Array(words.buffer)
  const started = performance.now()
  let reading = 0
  for (let file = 0; file < shape.count; file++) {
    const t = performance.now()
    const h = must(store.open(ROOT_INO, pathOf(shape, file), OpenFlag.READ, 0), "open")
    if (must(store.read(h, bytes, 0), "read") !== bytes.length) throw new Error(`file ${file} is short`)
    store.close(h)
    reading += performance.now() - t
    fill(want, file, round)
    for (let i = 0; i < want.length; i++) if (words[i] !== want[i]) throw new Error(`file ${file} differs at word ${i}`)
  }
  return { verifiedMs: performance.now() - started, readingMs: reading }
}

const TASKS = { [Task.FILL]: fillVolume, [Task.PULSE]: pulse, [Task.SYNCS]: syncs, [Task.VERIFY]: verify }
addEventListener("message", (event: MessageEvent<VolumeOrder>) => {
  const { memory, at, owner, task } = event.data
  try {
    const store = new SharedStore(memory, at, owner)
    store.onSync = () => {
      asked.syncs++
      return store.waitSync(store.askSync())
    }
    store.loader = {
      load: (ino, first, count) => {
        asked.loads++
        return askLoad(store.w, store.owner, ino, first, count)
      },
      names: (directory) => askLoad(store.w, store.owner, directory, LOAD_NAMES, 0),
    }
    postMessage({ ok: TASKS[task](store, event.data) })
  } catch (error) {
    // WebKit's stack does not have the message.
    const { message, stack } = error as Error
    postMessage({ error: `${message}\n${stack}` })
  }
})
