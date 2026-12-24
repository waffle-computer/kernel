/** The page looks after all words of the kernel with one timer, however much changes. */
import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test"
import { Notices } from "../../../../kernel/page/own/notices.ts"

const WORDS = 2
const LOOKS = 20
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

test("words that change at every look leave one timer, and none after the end", () => {
  const notices = new Notices(
    new Int32Array(new SharedArrayBuffer(WORDS * Int32Array.BYTES_PER_ELEMENT)),
  )
  let looks = 0
  for (let at = 0; at < WORDS; at++)
    notices.watch(at, () => {
      looks++
      notices.sooner()
    })
  while (looks < LOOKS) {
    jest.advanceTimersByTime(1)
    expect(jest.getTimerCount()).toBe(1)
  }
  notices.stop()
  expect(jest.getTimerCount()).toBe(0)
})
test("a watch that ends in its own look waits for nothing any more", async () => {
  const waits = spyOn(Atomics, "waitAsync")
  const notices = new Notices(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)))
  let looks = 0
  try {
    const leave = notices.watch(0, () => {
      looks++
      leave()
    })
    // The first look comes in a microtask.
    await Promise.resolve()
    expect(looks).toBe(1)
    expect(waits).not.toHaveBeenCalled()
  } finally {
    waits.mockRestore()
    notices.stop()
  }
})
