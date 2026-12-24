/** The page looks after all words of the kernel with one timer, however much changes. */
import { afterEach, beforeEach, expect, jest, test } from "bun:test"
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
