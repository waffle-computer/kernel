/// <reference lib="webworker" />
import { askLoad } from "../shared/disk-loop.ts"
import { type Layout, PAGE } from "../shared/layout.ts"
import { SharedStore } from "../shared/shared-store.ts"
import { OpenFlag, ROOT_INO } from "../store.ts"
import { summary } from "./stats.ts"

export interface ClearOrder { memory: SharedArrayBuffer; at: Layout; owner: number }
export interface SaveOrder { value: number; times: number }

let store: SharedStore
/** A program that writes a block and calls fsync, as often as it is told. */
function save({ value, times }: SaveOrder): object {
  const h = store.open(ROOT_INO, "/saved", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  const errnos = new Set<number>()
  const took: number[] = []
  for (let i = 0; i < times; i++) {
    const wrote = store.write(h < 0 ? 0 : h, new Uint8Array(PAGE).fill(value), 0)
    const started = performance.now()
    const errno = store.sync()
    took.push(performance.now() - started)
    errnos.add(wrote < 0 ? wrote : errno)
  }
  store.close(h)
  return { errnos: Array.from(errnos), syncMs: summary(took) }
}
/** What the file holds, read from disk if it has to be. */
function read(): number {
  const h = store.open(ROOT_INO, "/saved", OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(PAGE)
  const n = store.read(h, into, 0)
  store.close(h)
  return n === PAGE ? into[0]! : n
}

addEventListener("message", (event: MessageEvent<ClearOrder | SaveOrder | { read: true }>) => {
  const { data } = event
  if ("memory" in data) {
    store = new SharedStore(data.memory, data.at, data.owner)
    store.onSync = () => store.waitSync(store.askSync())
    store.loader = { load: (ino, first, count) => askLoad(store.w, store.owner, ino, first, count) }
    postMessage({ done: {} })
    return
  }
  postMessage({ done: "read" in data ? { read: read() } : save(data) })
})
