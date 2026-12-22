/// <reference lib="webworker" />
import { askLoad } from "../shared/disk-loop.ts"
import type { Layout } from "../shared/layout.ts"
import { SharedStore } from "../shared/shared-store.ts"
import { OpenFlag, ROOT_INO } from "../store.ts"
import { must } from "../tree-input.ts"

export interface VolumeOrder { memory: SharedArrayBuffer; at: Layout; owner: number; files: number; /** Write every file this often; 0 only reads. */ rounds: number; expected: number }
const FILE = 1 << 20

/** Each file's bytes follow from its number and the round that wrote it. */
function fill(bytes: Uint8Array, file: number, round: number): Uint8Array {
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 12) + file * 7 + round) & 255
  return bytes
}

function run(order: VolumeOrder): unknown {
  const store = new SharedStore(order.memory, order.at, order.owner)
  store.onSync = () => store.waitSync(store.askSync())
  store.loader = { load: (ino, first, count) => askLoad(store.w, store.owner, ino, first, count) }
  const bytes = new Uint8Array(FILE)
  const open = (i: number, flags: number): number => must(store.open(ROOT_INO, `/f${i}`, flags, 0o644), "open")
  let longestWrite = 0
  for (let round = 1; round <= order.rounds; round++) {
    for (let i = 0; i < order.files; i++) {
      const h = open(i, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ)
      fill(bytes, i, round)
      const t = performance.now()
      if (must(store.write(h, bytes, 0), "write") !== FILE) throw new Error("short write")
      longestWrite = Math.max(longestWrite, performance.now() - t)
      store.close(h)
    }
    must(store.sync(), "sync")
  }
  // Every byte, from the log wherever it left memory.
  const want = new Uint8Array(FILE)
  const started = performance.now()
  for (let i = 0; i < order.files; i++) {
    const h = open(i, OpenFlag.READ)
    if (must(store.read(h, bytes, 0), "read") !== FILE) throw new Error(`file ${i} is short`)
    fill(want, i, order.expected)
    if (bytes.some((b, k) => b !== want[k])) throw new Error(`file ${i} has wrong bytes`)
    store.close(h)
  }
  return { longestWrite, checkedMs: performance.now() - started }
}

addEventListener("message", (event: MessageEvent<VolumeOrder>) => {
  try {
    postMessage({ ok: run(event.data) })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
