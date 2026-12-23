/// <reference lib="webworker" />
/** Copies and closes a descriptor with the fast calls until it is ended. It rests between two calls, for a random time. */
import { Head, LOCK_OWNER } from "../../../files/src/shared/layout.ts"
import { Files } from "../../files.ts"
import { Kernel } from "../../kernel/kernel.ts"
import { type Beside, makeFast } from "../fast.ts"
import { Count, lockOf, type Start, STORE } from "./words.ts"

const COPY = 5
/** Between two calls, and between the look at the descriptor and the lock. Longer than the page has the lock to mark a Worker. */
const LONGEST_REST_MS = 0.5
function rest(): void {
  for (const end = performance.now() + Math.random() * LONGEST_REST_MS; performance.now() < end; );
}

function work({ memory, counts: shared, number, row, heldMs }: Start): void {
  const kernel = new Kernel(memory, STORE, number)
  const files = new Files(memory, STORE, number + 1)
  kernel.begin()
  const { words } = kernel
  const counts = new Int32Array(shared)
  const me = number + 1
  const [lock, retired] = [STORE.base + Head.LOCK, STORE.base + Head.RETIRED + me]
  const isMine = (): boolean => (Atomics.load(words, lock) & LOCK_OWNER) === me
  /** Runs around every store of a fast call, and between winning the lock with a mark and giving it back. */
  const step = (): void => {
    if (Atomics.load(words, retired) === 0) {
      if (!isMine()) Atomics.add(counts, Count.WITHOUT, 1)
      return
    }
    if (!isMine()) return
    Atomics.add(counts, Count.WON, 1)
    for (const end = performance.now() + heldMs; performance.now() < end; );
    if (!isMine()) Atomics.add(counts, Count.TAKEN, 1)
  }
  Object.assign(globalThis, { beforeTake: rest })
  const fast = makeFast(kernel, files, {} as Beside, step)
  for (;;) {
    const isRight = fast.dup(row, 0, COPY, 0) === COPY && fast.close(row, COPY) === 0
    // What a marked one is told reaches nobody.
    if (Atomics.load(words, retired) === 0) Atomics.add(counts, isRight ? Count.CALLS : Count.REFUSED, 1)
    rest()
  }
}
onmessage = ({ data }: MessageEvent<Start>) => {
  // Held until the browser has really ended this Worker.
  void navigator.locks.request(lockOf(data.number), async () => {
    postMessage("began")
    await new Promise((resolve) => setTimeout(resolve))
    work(data)
  })
}
