import { Head, IS_RETIRED, LOCK_NUMBER, LOCK_WAITERS, ONE_TURN, PAGE_WAITS } from "./store.ts"
import { nextTurn, sleep } from "./sleep.ts"
/** So long a page looks again whenever it has nothing else to do. Whoever still has the lock then may have been ended with it. */
const EAGER_MS = 10

/** A sleeper looks again this often, in case the holder was ended before it could wake anyone. */
const PARK_MS = 50

/** A page found the lock taken, and may not wait for it. It has changed nothing yet, so it can do all of it again later. */
export class LockTaken extends Error {}

/** Nothing when somebody else has the lock. */
export function unlessTaken<T>(call: () => T): { readonly answer: T } | undefined {
  try {
    return { answer: call() }
  } catch (error) {
    if (error instanceof LockTaken) return undefined
    throw error
  }
}

/** Work under the lock. It is over when it returns, so it can't be a promise: the lock would be given back before the work is done. */
export type UnderLock<T> = () => Settled<T>

export type Settled<T> = T extends PromiseLike<unknown> ? never : T

export function holderOf(words: Int32Array): number {
  return Atomics.load(words, Head.LOCK) & LOCK_NUMBER
}

export function isRetired(words: Int32Array, owner: number, alive: number): boolean {
  return Atomics.load(words, Head.RETIRED + owner) !== alive
}

interface Sleeper {
  readonly mine: number
  readonly owner: number
  readonly alive: number
  readonly chaos: (() => void) | undefined
  parks: number
  onRetired(): never
}

interface PageWait {
  nextLook(begin: number): Promise<void>
  endLooking(): void
  again<T>(work: () => T | undefined): Promise<T>
}

/**
 * Wait for a call that takes the lock by itself, as each in Rust does. When somebody else has it, the call has changed
 * nothing, and is made again. So it is one change, or the caller knows how far it got.
 */
export async function whenFree<T>(
  page: PageWait,
  call: UnderLock<T>,
  limitMs = Infinity,
  isPointless = (): boolean => false,
): Promise<T | undefined> {
  const begin = performance.now()
  const look = (): { readonly answer: T | undefined } | undefined => {
    const done = unlessTaken(call)
    if (done) return done
    return performance.now() - begin > limitMs || isPointless() ? { answer: undefined } : undefined
  }
  const done = look() ?? (await page.again(look))
  return done.answer
}

/** For a page that has found the lock taken: does `work` again until that answers something. Meanwhile a long write steps aside for it. */
export async function again<T>(page: PageWait, work: () => T | undefined): Promise<T> {
  const begin = performance.now()
  try {
    for (;;) {
      await page.nextLook(begin)
      const result = work()
      if (result !== undefined) return result
    }
  } finally {
    // Also when `work` throws, or a writer steps aside for a page that doesn't come.
    page.endLooking()
  }
}

/** A page has found the lock taken, also when it looked first, at `begin`. This ends when it should look again. */
export function nextLook(words: Int32Array, begin: number): Promise<void> {
  Atomics.or(words, Head.TURNS, PAGE_WAITS)
  noteWaiter(words)
  if (performance.now() - begin < EAGER_MS) return nextTurn()
  return new Promise((resolve) => setTimeout(resolve))
}

/** After `nextLook` the page has had the lock, or it doesn't want it any more. */
export function endLooking(words: Int32Array, countsTurns: boolean): void {
  Atomics.and(words, Head.TURNS, ~PAGE_WAITS)
  countTurn(words, countsTurns)
}

/** This one had to wait, and has the lock now. Whoever has stepped aside can go on. */
export function countTurn(words: Int32Array, countsTurns: boolean): void {
  if (!countsTurns) return
  Atomics.add(words, Head.TURNS, ONE_TURN)
  Atomics.notify(words, Head.TURNS)
}

/** Tell the holder that somebody waits, so that it steps aside between two steps. Answers the word, or 0 when it has just changed. */
export function noteWaiter(w: Int32Array): number {
  const seen = Atomics.load(w, Head.LOCK)
  if (seen === 0) return 0
  const marked = seen | LOCK_WAITERS
  if (marked !== seen && Atomics.compareExchange(w, Head.LOCK, seen, marked) !== seen) return 0
  return marked
}

export function park(w: Int32Array, worker: Sleeper): void {
  const marked = noteWaiter(w)
  if (marked === 0) return
  worker.parks++
  sleep(w, Head.LOCK, marked, PARK_MS)
  if (w[Head.RETIRED + worker.owner] !== worker.alive) worker.onRetired()
}

/** Others may be asleep too, and only one of them was woken: the bit says so to whoever gives the lock back next. */
export function takenFrom(w: Int32Array, worker: Sleeper): number | undefined {
  const seen = Atomics.load(w, Head.LOCK)
  // A Worker that is being stopped can win the lock once more and be gone before it gives it back. It changes
  // nothing after its mark was set, so the lock can be taken from it at any time. This may take long between the look and
  // the swap. When the number belongs to another Worker by then, that one has another word in the lock, and the swap fails.
  if (seen !== 0 && (Atomics.load(w, Head.RETIRED + (seen & LOCK_NUMBER)) & IS_RETIRED) === 0)
    return undefined
  worker.chaos?.()
  if (Atomics.compareExchange(w, Head.LOCK, seen, worker.mine | LOCK_WAITERS) !== seen)
    return undefined
  return seen
}
