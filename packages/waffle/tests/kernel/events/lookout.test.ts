/** The page looks at the shared tables by itself now and then, with one timer at a time. */
import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { Lookout } from "../../../kernel/events/lookout.ts"

const FIRST_LOOK_MS = 4
const LONG_MS = 10_000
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
  while (busy.looks() < FOUND) jest.advanceTimersByTime(1)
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
