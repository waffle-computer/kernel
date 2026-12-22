/// <reference lib="webworker" />
import { askLoad } from "../shared/disk-loop.ts"
import type { Layout } from "../shared/layout.ts"
import { SharedStore } from "../shared/shared-store.ts"
import { OpenFlag, ROOT_INO } from "../store.ts"

export const FILES = 5
/**
 * Change number i replaces the file `cur-(i mod 5)` by rename and then writes i into `count`.
 * So a volume whose count is k must have the five newest files of k, or of k+1 for the next one.
 */
addEventListener("message", (event: MessageEvent<{ memory: SharedArrayBuffer; at: Layout; from: number; synced: SharedArrayBuffer; syncEvery: number }>) => {
  const { memory, at, from, synced, syncEvery } = event.data
  const store = new SharedStore(memory, at, 2)
  store.onSync = () => store.waitSync(store.askSync())
  store.loader = { load: (ino, first, count) => askLoad(store.w, store.owner, ino, first, count) }
  const done = new Int32Array(synced)
  const open = (path: string, flags: number): number => {
    const h = store.open(ROOT_INO, path, OpenFlag.WRITE | OpenFlag.CREAT | flags, 0o644)
    if (h < 0) throw new Error(`${path}: ${h}`)
    return h
  }
  const count = open("/count", 0)
  postMessage({ started: true })
  for (let i = from; ; i++) {
    const h = open("/new", OpenFlag.TRUNC)
    store.write(h, new Uint8Array(new Int32Array(1 + ((i * 977) % 6000)).fill(i).buffer), 0)
    store.close(h)
    const errno = store.rename(ROOT_INO, "/new", ROOT_INO, `/cur-${i % FILES}`)
    if (errno < 0) throw new Error(`rename ${errno}`)
    store.write(count, new Uint8Array(new Int32Array([i]).buffer), 0)
    Atomics.store(done, 1, i)
    if (syncEvery > 0 && i % syncEvery === 0 && store.sync() === 0) Atomics.store(done, 0, i)
  }
})
