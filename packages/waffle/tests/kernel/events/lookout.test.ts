/** The page looks at the shared tables by itself now and then, with one timer at a time. */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { Lookout } from "../../../kernel/events/lookout.ts"
import { Notices } from "../../../kernel/page/own/notices.ts"
import { nextTurn } from "../../../kernel/tables/sleep.ts"

const FIRST_LOOK_MS = 4
const LONG_MS = 10_000
/** A changed word is heard of in one of the next turns. */
const MOST_TURNS = 1000
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

/** `finds` says for each look whether it finds something. */
function looksOf(finds: (look: number) => boolean) {
  const words = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  let looks = 0
  const lookout = new Lookout(words, 0, () => {
    looks++
    if (finds(looks)) lookout.sooner()
  })
  return { words, lookout, looks: () => looks }
}

test("a look that finds something leaves one timer behind", () => {
  const { lookout } = looksOf(() => true)
  for (let look = 0; look < 5; look++) {
    jest.advanceTimersByTime(FIRST_LOOK_MS)
    expect(jest.getTimerCount()).toBe(1)
  }
  lookout.stop()
  expect(jest.getTimerCount()).toBe(0)
})
test("a page that has found something many times looks as seldom afterwards as one that never has", () => {
  const FOUND = 40
  const busy = looksOf((look) => look <= FOUND && look % 2 === 0)
  for (let ms = 0; ms < LONG_MS && busy.looks() < FOUND; ms++) jest.advanceTimersByTime(1)
  expect(busy.looks()).toBeGreaterThanOrEqual(FOUND)
  jest.advanceTimersByTime(LONG_MS)
  const before = busy.looks()
  jest.advanceTimersByTime(LONG_MS)
  const later = busy.looks() - before
  busy.lookout.stop()

  const quiet = looksOf(() => false)
  jest.advanceTimersByTime(LONG_MS)
  const first = quiet.looks()
  jest.advanceTimersByTime(LONG_MS)
  expect(later).toBe(quiet.looks() - first)
  quiet.lookout.stop()
})
/** How many wait for a change of the word. An unfinished wait keeps the shared memory. */
const waitersOf = (words: Int32Array): number => Atomics.notify(words, 0)
test("whoever has stopped looking waits for no change any more", async () => {
  const [stopped, other] = [looksOf(() => false), looksOf(() => false)]
  await Promise.resolve()
  stopped.lookout.stop()
  expect([waitersOf(stopped.words), waitersOf(other.words)]).toEqual([0, 1])
  other.lookout.stop()
})
test("whoever stops in the middle of a look doesn't begin to wait after it", async () => {
  const words = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  let looks = 0
  const lookout = new Lookout(words, 0, () => {
    looks++
    lookout.stop()
  })
  await Promise.resolve()
  expect([looks, waitersOf(words), jest.getTimerCount()]).toEqual([1, 0, 0])
})

/** No timer goes off meanwhile. */
async function until(isDone: () => boolean): Promise<void> {
  for (let turn = 0; turn < MOST_TURNS && !isDone(); turn++) await nextTurn()
}
/** The two that look for the page. Both call `look`, and answer how to end that. */
const LOOKERS: Readonly<Record<string, (words: Int32Array, look: () => void) => () => void>> = {
  Lookout: (words, look) => {
    const lookout = new Lookout(words, 0, look)
    return () => lookout.stop()
  },
  Notices: (words, look) => {
    const notices = new Notices(words)
    notices.watch(0, look)
    return () => notices.stop()
  },
}
describe.each(Object.entries(LOOKERS))("%s: after a look that throws", (_, begin) => {
  /** Every look throws. */
  function failing() {
    const errors: unknown[] = []
    const report = spyOn(globalThis, "reportError").mockImplementation((error) => {
      errors.push(error)
    })
    const words = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    let looks = 0
    const stop = begin(words, () => {
      looks++
      throw new Error("the look's own")
    })
    const end = async (): Promise<void> => {
      stop()
      // Some are told in a later turn.
      await until(() => errors.length === looks)
      report.mockRestore()
    }
    return { words, looks: () => looks, errors, end }
  }

  test("the next one comes by itself", async () => {
    const { looks, end } = failing()
    jest.advanceTimersByTime(LONG_MS)
    const before = looks()
    jest.advanceTimersByTime(LONG_MS)
    expect(looks()).toBeGreaterThan(before)
    await end()
    expect(jest.getTimerCount()).toBe(0)
  })
  test("the next one comes when the word changes, and each error is told", async () => {
    const { words, looks, errors, end } = failing()
    await until(() => looks() > 0)
    for (let change = 1; change <= 3; change++) {
      const before = looks()
      Atomics.add(words, 0, 1)
      Atomics.notify(words, 0)
      await until(() => looks() > before)
      expect(looks()).toBeGreaterThan(before)
    }
    await end()
    expect(errors.map(String)).toEqual(Array(looks()).fill("Error: the look's own"))
  })
})
