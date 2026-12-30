/** Plays a Worker that writes much, or one that is asleep on the lock, for `lock-turns.test.ts`. */
import { Head, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { SharedLock } from "../core.ts"

export const Side = { Writer: "writer", Sleeper: "sleeper" } as const
export interface Played {
  readonly side: (typeof Side)[keyof typeof Side]
  /** The store's, with the lock. */
  readonly words: Int32Array
  readonly owner: number
  /** Becomes 1 when somebody else than the writer has had the lock. */
  readonly had: Int32Array
}
/** The write is over after so many steps, and whoever was left out until then has the lock at last. */
export const STEPS = 3000
const STEP_MS = 0.1
/** Longer than it takes to wake up on a computer that has nothing else to do. */
const SLOW_MS = 0.5

onmessage = ({ data }: MessageEvent<Played>) => {
  const lock = new SharedLock(data.words, data.owner)
  if (data.side === Side.Sleeper) return sleepOnce(lock, data)
  postMessage(write(lock, data))
}
/** Answers how many steps it made until somebody else had the lock. */
function write(lock: SharedLock, { words, had }: Played): number {
  lock.take()
  while ((Atomics.load(words, Head.LOCK) & LOCK_WAITERS) === 0);
  let steps = 1
  for (; steps < STEPS && Atomics.load(had, 0) === 0; steps++) {
    lock.drop()
    lock.stepAside()
    lock.take()
    for (const end = performance.now() + STEP_MS; performance.now() < end;);
  }
  lock.drop()
  return steps
}
function sleepOnce(lock: SharedLock, { had }: Played): void {
  while (lock.holder === 0);
  const nap = new Int32Array(new SharedArrayBuffer(4))
  // It has seen that the lock is free. If somebody else has it by the time that this one gets on, it has to sleep again.
  lock.chaos = () => void Atomics.wait(nap, 0, 0, SLOW_MS)
  lock.take()
  Atomics.store(had, 0, 1)
  lock.drop()
}
