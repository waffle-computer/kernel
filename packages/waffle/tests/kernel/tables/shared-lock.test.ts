/** The lock of the tables can't be used wrongly without a word: the disk Worker and the owner of the tables still take it here. */
import { expect, spyOn, test } from "bun:test"
import { NO_HOLDER } from "../../../kernel/tables/lock.ts"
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

test("two page calls share one look per timeout while a Worker keeps the lock", async () => {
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
    const look = async (): Promise<void> => {
      while (page.holder !== NO_HOLDER) await page.nextLook(-Infinity)
    }
    const both = Promise.all([look(), look()])
    // A wake from a previous release arrives while the lock is taken again.
    const woken = Atomics.notify(words, Head.LOCK, 1)
    await Bun.sleep(HOLD_MS)
    const looks = waits.mock.calls.length
    const expired = waits.mock.results.filter(({ value }) => Bun.peek(value.value) === "timed-out")
    worker.postMessage(null)
    await both
    // Each expired wait and the one wake allow one more look after the first.
    expect(looks).toBe(1 + woken + expired.length)
  } finally {
    worker.terminate()
  }
})

test("a page that gives up after a wake leaves the new holder marked", async () => {
  const { page, words, other } = twoLocks()
  page.mayPark = false
  other.take()
  const next = page.nextLook(-Infinity)
  other.drop()
  other.take()
  await next
  expect(words[Head.LOCK]).toBe(other.mine | LOCK_WAITERS)
  other.drop()
})
