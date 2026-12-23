/// <reference lib="webworker" />
import { loaderFor } from "../shared/disk-loop.ts"
import { type Layout, PAGE } from "../shared/layout.ts"
import { SharedStore } from "../shared/shared-store.ts"
import { Errno, OpenFlag, ROOT_INO } from "../store.ts"
import { must } from "../tree-input.ts"

export interface LostOrder { memory: SharedArrayBuffer; at: Layout; owner: number }
const PAGES = 200

/** Changes and syncs until the disk Worker is gone, then says what each kind of call answers. */
addEventListener("message", (event: MessageEvent<LostOrder>) => {
  const { memory, at, owner } = event.data
  const store = new SharedStore(memory, at, owner)
  store.onSync = () => store.waitSync(store.askSync())
  store.loader = loaderFor(store.w, store.owner)
  const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
  try {
    const cold = must(store.open(ROOT_INO, `/cold-${owner}`, NEW, 0o644), "open")
    must(store.write(cold, new Uint8Array(PAGES * PAGE).fill(1), 0), "write")
    const warm = must(store.open(ROOT_INO, `/warm-${owner}`, NEW, 0o644), "open")
    const bytes = new Uint8Array(20 * PAGE)
    let errno = 0
    let round = 0
    let written = 0
    postMessage({ started: true })
    while (errno === 0) {
      bytes.fill(++round)
      errno = Math.min(0, store.write(warm, bytes, (round % 40) * bytes.length))
      if (errno !== 0) break
      written = round
      errno = store.sync()
    }
    const heardAt = performance.timeOrigin + performance.now()
    // What is still in memory can be read. What is not is an error, never something else.
    const last = new Uint8Array(PAGE)
    const readWarm = store.read(warm, last, (written % 40) * bytes.length)
    // On a busy machine the disk can be gone before the first write is done. The file is still empty then.
    const length = written === 0 ? 0 : PAGE
    const isRight = readWarm === -Errno.IO || (readWarm === length && last.subarray(0, length).every((b) => b === (written & 255)))
    const readCold = store.read(cold, new Uint8Array(PAGES * PAGE), 0)
    // Each of these takes the lock, so they also show that the disk Worker did not keep it.
    const [syncAgain, writeAgain, makeAgain] = [store.sync(), store.write(warm, bytes, 0), store.mkdir(ROOT_INO, "/no", 0o755)]
    postMessage({ ended: { errno, heardAt, round, syncAgain, writeAgain, makeAgain, readWarm, isRight, readCold } })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
