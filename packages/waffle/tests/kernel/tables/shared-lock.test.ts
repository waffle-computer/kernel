/** The lock of the tables can't be used wrongly without a word: the disk Worker and the owner of the tables still take it here. */
import { expect, spyOn, test } from "bun:test"
import { LockTaken, nextLook, NO_HOLDER } from "../../../kernel/tables/lock.ts"
import { Head, layoutOf, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { LOCK_MISUSED, LockMisused, SharedLock } from "../../../kernel/tables/shared-lock.ts"

const AT = layoutOf({ inodes: 64, dentries: 128, handles: 8, pages: 64 })
const [PAGE_NUMBER, OTHER_NUMBER] = [2, 3]

function twoLocks() {
  const words = new Int32Array(new SharedArrayBuffer(AT.bytes))
  return {
    words,
    page: new SharedLock(words, PAGE_NUMBER),
    other: new SharedLock(words, OTHER_NUMBER),
  }
}
function misuse(act: () => void): string {
  try {
    act()
  } catch (error) {
    if (error instanceof LockMisused) return error.message
    throw error
  }
  return "nothing was wrong"
}

test("whoever gives the lock back must have it, and it stays with the one who does", () => {
  const { page, other } = twoLocks()
  expect(other.tryTake()).toBe(true)
  expect(misuse(() => page.drop())).toBe(`${LOCK_MISUSED}: 2 gives the lock back, and 3 has it`)
  expect(other.held()).toBe(true)
  other.drop()
  expect(misuse(() => other.drop())).toBe(`${LOCK_MISUSED}: 3 gives the lock back, and 0 has it`)
})

test("whoever takes the lock hears of somebody who is still at work under it", () => {
  const { words, page, other } = twoLocks()
  other.take()
  // It loses the lock in the middle of its change.
  Atomics.store(words, Head.LOCK, 0)
  expect(misuse(() => page.take())).toStartWith(
    `${LOCK_MISUSED}: 2 has the lock, and 3 is at work under it`,
  )
})

test("a page that keeps the lock is found at the end of that turn, once for each time", async () => {
  const { page } = twoLocks()
  page.mayPark = false
  const found: string[] = []
  page.onMisused = (what) => void found.push(what)
  page.take()
  expect(found).toEqual([])
  await Promise.resolve()
  expect(found).toEqual(["the page still has the lock at the end of a turn"])
  page.drop()
  page.take()
  page.drop()
  await Promise.resolve()
  expect(found).toHaveLength(1)
})

const HOLD_MS = 200
const HANG_MS = 30_000

/** Start past the eager period so both calls park from their first attempt. */
function parkImmediately(page: SharedLock, words: Int32Array) {
  return spyOn(page, "nextLook").mockImplementation(() => nextLook(words, -Infinity, false))
}

test("two page calls share one wait and each retries once per wake or timeout", async () => {
  const { page, words } = twoLocks()
  page.mayPark = false
  const worker = new Worker(new URL("hold-lock.ts", import.meta.url))
  const held = Promise.withResolvers<unknown>()
  worker.onmessage = held.resolve
  worker.onerror = held.reject
  try {
    worker.postMessage({ words, owner: OTHER_NUMBER })
    await held.promise
    using waits = spyOn(Atomics, "waitAsync")
    using slow = parkImmediately(page, words)
    const attempts = [0, 0]
    const take = (caller: number) => (): true => {
      attempts[caller]!++
      if (!page.tryTake()) throw new LockTaken()
      page.drop()
      return true
    }
    const both = Promise.all(attempts.map((_, i) => page.whenFree(take(i))))
    expect(slow).toHaveBeenCalledTimes(2)
    // A wake from a previous release arrives while the lock is taken again.
    const woken = Atomics.notify(words, Head.LOCK, 1)
    await Bun.sleep(HOLD_MS)
    const retries = attempts.map((count) => count - 1)
    const parks = waits.mock.calls.length
    const expired = waits.mock.results.filter(
      (r) => r.type === "return" && r.value.async && Bun.peek(r.value.value) === "timed-out",
    )
    worker.postMessage(null)
    expect(await both).toEqual([true, true])
    // Only one wait is still pending. Both callers had a chance to notice cancellation.
    const events = woken + expired.length
    expect(retries).toEqual([events, events])
    expect(parks).toBe(events + 1)
  } finally {
    worker.terminate()
  }
})

/** A release wakes the page first. The same Worker takes the lock again before that wake arrives. */
function wakePageFirst() {
  const { page, words, other } = twoLocks()
  page.mayPark = false
  other.take()
  // Hold the first wait open through the release, even if the test thread is paused.
  const nativeWait = Atomics.waitAsync
  using wait = spyOn(Atomics, "waitAsync").mockImplementationOnce(() =>
    nativeWait(words, Head.LOCK, other.mine | LOCK_WAITERS, HANG_MS),
  )
  using slow = parkImmediately(page, words)
  let stopped = false
  const busy = (): never => {
    throw new LockTaken()
  }
  const call = page.whenFree(busy, Infinity, () => stopped)
  expect(slow).toHaveBeenCalledTimes(1)
  expect(wait).toHaveBeenCalledTimes(1)
  const sleeper = nativeWait(words, Head.LOCK, other.mine | LOCK_WAITERS, HANG_MS)
  other.drop()
  other.take()
  stopped = true
  return { call, sleeper, words, other }
}

test("the page gives up after a wake and the next release wakes the sleeper", async () => {
  const { call, sleeper, words, other } = wakePageFirst()
  expect(await call).toBeUndefined()
  expect(words[Head.LOCK]).toBe(other.mine | LOCK_WAITERS)
  other.drop()
  expect(await sleeper.value).toBe("ok")
})

test("the new holder releases during marking, so the page must pass the wake on", async () => {
  const { call, sleeper, words, other } = wakePageFirst()
  type Swap = (w: Int32Array, at: number, seen: number, marked: number) => number
  const ints: { compareExchange: Swap } = Atomics
  const swap = ints.compareExchange
  using mark = spyOn(ints, "compareExchange").mockImplementationOnce((...args) => {
    other.drop()
    return swap(...args)
  })
  expect(await call).toBeUndefined()
  expect(mark).toHaveBeenCalledWith(words, Head.LOCK, other.mine, other.mine | LOCK_WAITERS)
  expect(words[Head.LOCK]).toBe(NO_HOLDER)
  expect(Atomics.notify(words, Head.LOCK)).toBe(0)
  expect(await sleeper.value).toBe("ok")
})
