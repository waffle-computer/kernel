import { expect, test } from "bun:test"
import { inSteps, sleep } from "../src/shared/sleep.ts"

/** A clock that only sleeping moves. */
function asleep(limitMs: number, wakeAt = Infinity): { steps: number[]; at: number } {
  const steps: number[] = []
  let clock = 0
  const wait = inSteps((_view, _at, _expected, ms = Infinity) => {
    steps.push(ms)
    const isWoken = clock + ms >= wakeAt
    clock = Math.min(clock + ms, wakeAt)
    return isWoken ? "ok" : "timed-out"
  }, () => clock)
  wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, limitMs)
  return { steps, at: clock }
}

test("the steps of a sleep grow, and none is longer than a second", () => {
  const { steps, at } = asleep(Infinity, 5500)
  expect(steps.slice(0, 6)).toEqual([16, 32, 64, 128, 256, 512])
  expect(steps.length).toBe(11)
  expect(Math.max(...steps)).toBe(1000)
  expect(at).toBe(5500)
})
test("a sleep never ends after its limit, and not before it when that is a second or less", () => {
  for (const limit of [1, 16, 17, 100, 999, 1000, 1001, 3000, 7321]) {
    const { at } = asleep(limit)
    expect(at).toBeGreaterThanOrEqual(Math.min(limit, 1000))
    expect(at).toBeLessThanOrEqual(limit + 1)
  }
})
test("a short sleep is as long as asked", () => {
  const before = performance.now()
  sleep(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
  expect(performance.now() - before).toBeGreaterThanOrEqual(39)
})
