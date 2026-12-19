import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { withinProgressLimit } from "./progress-limit.js"

const LIMIT_MS = 1_000

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

test("work of many steps may take longer than the limit", async () => {
  const work = Promise.withResolvers<string>()
  const result = withinProgressLimit("steps", LIMIT_MS, (progress) => {
    for (let step = 0; step < 10; step++) {
      jest.advanceTimersByTime(LIMIT_MS - 1)
      progress()
    }
    return work.promise
  })
  work.resolve("done")
  expect(await result).toBe("done")
})

test("work that stops making progress fails with its name", async () => {
  let progress = () => {}
  const result = withinProgressLimit("stuck case", LIMIT_MS, (report) => {
    progress = report
    return new Promise(() => {})
  })
  jest.advanceTimersByTime(LIMIT_MS - 1)
  progress()
  jest.advanceTimersByTime(LIMIT_MS)
  await expect(result).rejects.toThrow("stuck case: no progress for 1 s")
})

test("work that fails keeps its own error", async () => {
  const failing = withinProgressLimit("failing", LIMIT_MS, () => Promise.reject(new Error("own")))
  await expect(failing).rejects.toThrow("own")
})
