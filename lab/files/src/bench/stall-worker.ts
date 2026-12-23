/// <reference lib="webworker" />
import { loaderFor } from "../shared/disk-loop.ts"
import { type Layout, PAGE } from "../shared/layout.ts"
import { SharedStore } from "../shared/shared-store.ts"
import { newStat, OpenFlag, ROOT_INO } from "../store.ts"
import { must } from "../tree-input.ts"

export const StallTask = { PREPARE: "prepare", SYNC: "sync", WORK: "work", COLD: "cold", FLOOD: "flood", VERIFY: "verify" } as const
export type StallTask = (typeof StallTask)[keyof typeof StallTask]
export interface StallOrder { memory: SharedArrayBuffer; at: Layout; owner: number; task: StallTask }

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
/** What is deleted keeps its row and its name until a commit has gone through. Twice this many fit in the tables. */
const ROUNDS = 300
const ROUND_MS = 10
/** Together more than the page cache, so that the first of them is only on disk in the end. */
const FILES = 12
const FILE_PAGES = 100
const FLOOD_PAGES = 2048

function put(store: SharedStore, path: string, pages: number, value: number): void {
  const h = must(store.open(ROOT_INO, path, NEW, 0o644), path)
  for (let i = 0; i < pages; i++) must(store.write(h, new Uint8Array(PAGE).fill(value), i * PAGE), path)
  store.close(h)
}
function isWhole(store: SharedStore, path: string, pages: number, value: number): boolean {
  const h = must(store.open(ROOT_INO, path, OpenFlag.READ, 0), path)
  const into = new Uint8Array(pages * PAGE)
  const n = store.read(h, into, 0)
  store.close(h)
  return n === into.length && into.every((byte) => byte === value)
}

/** What a program that needs nothing from the disk can do meanwhile, and the longest that one round of it took. */
function work(store: SharedStore): object {
  const stat = newStat()
  const pause = new Int32Array(new SharedArrayBuffer(4))
  let longestMs = 0
  for (let i = 0; i < ROUNDS; i++) {
    Atomics.wait(pause, 0, 0, ROUND_MS)
    const started = performance.now()
    put(store, "/work", 1, 5)
    must(store.stat(ROOT_INO, "/work", true, stat), "stat")
    must(store.rename(ROOT_INO, "/work", ROOT_INO, "/worked"), "rename")
    if (!isWhole(store, "/worked", 1, 5)) throw new Error("wrong bytes")
    must(store.unlink(ROOT_INO, "/worked"), "unlink")
    longestMs = Math.max(longestMs, performance.now() - started)
  }
  return { rounds: ROUNDS, longestMs }
}

const TASKS: Record<StallTask, (store: SharedStore) => object> = {
  [StallTask.PREPARE]: (store) => {
    for (let i = 0; i < FILES; i++) put(store, `/f${i}`, FILE_PAGES, i + 1)
    return { errno: store.sync() }
  },
  [StallTask.SYNC]: (store) => {
    put(store, `/synced-${store.owner}`, 1, 9)
    return { errno: store.sync() }
  },
  [StallTask.WORK]: work,
  [StallTask.COLD]: (store) => ({ isWhole: isWhole(store, "/f0", FILE_PAGES, 1) }),
  [StallTask.FLOOD]: (store) => {
    put(store, "/flood", FLOOD_PAGES, 3)
    return {}
  },
  [StallTask.VERIFY]: (store) => ({
    isWhole: isWhole(store, "/flood", FLOOD_PAGES, 3) && isWhole(store, "/synced-2", 1, 9) && Array.from({ length: FILES }, (_, i) => isWhole(store, `/f${i}`, FILE_PAGES, i + 1)).every(Boolean),
  }),
}

addEventListener("message", ({ data }: MessageEvent<StallOrder>) => {
  try {
    const store = new SharedStore(data.memory, data.at, data.owner)
    store.onSync = () => store.waitSync(store.askSync())
    store.loader = loaderFor(store.w, store.owner)
    postMessage({ done: { ...TASKS[data.task](store), at: performance.timeOrigin + performance.now() } })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
