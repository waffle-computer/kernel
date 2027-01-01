import { Head, IS_RETIRED, LOCK_NUMBER, LOCK_WAITERS } from "./store.ts"
import { waitOnPage } from "./page-wait.ts"
import { nextTurn, sleep } from "./sleep.ts"
/** So long a page looks again whenever it has nothing else to do. Whoever still has the lock then may have been ended with it. */
const EAGER_MS = 10

/** The lock and the diagnostic work word use zero when nobody holds them. */
export const NO_HOLDER = 0

/** A sleeper looks again this often, in case the holder was ended before it could wake anyone. */
const PARK_MS = 50
/** A page looks more often: WebKit loses some wake-ups, and nobody notifies after a Worker that was told to stop. */
const PAGE_PARK_MS = 4
/** All calls through the page's lock share one outstanding wait on its word. */
const pageWaits = new WeakMap<Int32Array, Promise<void>>()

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
}

/** A call already found the lock busy on this wake. The others still check their own limits. */
const stillTaken = new WeakSet<Promise<void>>()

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
  let done = unlessTaken(call)
  while (!done) {
    if (performance.now() - begin > limitMs || isPointless()) return undefined
    const next = page.nextLook(begin)
    await next
    if (stillTaken.has(next)) continue
    done = unlessTaken(call)
    if (!done) stillTaken.add(next)
  }
  return done.answer
}

/** For a page that has found the lock taken: does `work` again until that answers something. */
export async function again<T>(page: PageWait, work: () => T | undefined): Promise<T> {
  const begin = performance.now()
  for (;;) {
    await page.nextLook(begin)
    const result = work()
    if (result !== undefined) return result
  }
}

/**
 * Somebody who can't sleep now has found the lock taken, also when they looked first, at `begin`. This ends when they should look
 * again: with their next turn at first, and later once somebody gives the lock back. A timer of the page would do that a second late
 * while the page is hidden. A Worker's timers run as always, and it may sleep for the lock itself before its promise goes on. Then
 * nobody would hear of a wake-up for that.
 */
export function nextLook(words: Int32Array, begin: number, mayPark: boolean): Promise<void> {
  const marked = noteWaiter(words)
  if (performance.now() - begin < EAGER_MS) return nextTurn()
  if (mayPark) return new Promise((resolve) => setTimeout(resolve))
  // It is free, or has just changed hands. Nobody knows of this page, so nobody would wake it.
  if (marked === NO_HOLDER) return nextTurn()
  const pending = pageWaits.get(words)
  if (pending) return pending
  const waiting = waitOnPage(words, Head.LOCK, marked, PAGE_PARK_MS)
  // Others may change the word all the time, and the page has more to do than this.
  if (!waiting.async) return nextTurn()
  const next = waiting.value.then((outcome) => {
    pageWaits.delete(words)
    // The page may give up or take the lock unmarked. Leave the next wake to the current holder.
    // If the lock was free or changed during the swap, nobody has promised a wake.
    if (outcome === "ok" && noteWaiter(words) === NO_HOLDER) Atomics.notify(words, Head.LOCK, 1)
  })
  pageWaits.set(words, next)
  return next
}

/** Mark the lock so that its holder wakes a waiter. Zero means it changed meanwhile. */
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
