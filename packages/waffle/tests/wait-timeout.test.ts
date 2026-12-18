import { expect, test } from "bun:test"
import { hostWaitMs } from "../core/control/wait-timeout.js"

const LIMIT_NS = 2n ** 63n
/** Doubles are 1024 ns apart just below 2^63, and milliseconds rounded from them 1953 ns. */
const ROUNDED_TO_LIMIT_NS = LIMIT_NS - 1024n
const ONE_STEP_NS = 2048n

test("a timeout that rounds to 2^63 ns waits forever", () => {
  for (const ns of [LIMIT_NS - 1n, ROUNDED_TO_LIMIT_NS, LIMIT_NS, LIMIT_NS + ONE_STEP_NS])
    expect(hostWaitMs(ns)).toBe(Infinity)
})

test("the longest timeout below it stays finite and under 2^63 ns", () => {
  const ms = hostWaitMs(LIMIT_NS - ONE_STEP_NS)
  expect(ms).toBe(9_223_372_036_854.773)
  expect(ms * 1e6).toBeLessThan(2 ** 63)
})

test("other timeouts convert as they are, and a negative one waits forever", () => {
  expect([0n, 1n, 2_000_000n, 1_500_000_000n].map(hostWaitMs)).toEqual([0, 1e-6, 2, 1500])
  expect([-1n, -LIMIT_NS].map(hostWaitMs)).toEqual([Infinity, Infinity])
})
