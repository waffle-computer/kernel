import { expect, test } from "bun:test"
import { ClockOffset } from "../core/control/clock-offset.js"

const US = 1_000n

/** Exchange rounds with a reference `ahead` of this clock; `trips` are each way's delays. */
function exchange(ahead: bigint, trips: readonly (readonly [out: bigint, back: bigint])[]) {
  const offset = new ClockOffset()
  let now = 5_000_000n
  let rounds = 0
  for (const [out, back] of trips) {
    if (!offset.open) break
    const before = now
    const reference = now + out + ahead
    now += out + back
    offset.add(before, reference, now)
    rounds++
  }
  return { correction: offset.correction, open: offset.open, rounds }
}

test("one quick round is enough, and clocks that can agree are left alone", () => {
  const trips = Array.from({ length: 4 }, () => [20n * US, 30n * US] as const)
  expect(exchange(0n, trips)).toEqual({ correction: 0n, open: false, rounds: 1 })
})

test("a clock that is off takes every round and is off by at most half the best round trip", () => {
  const trips = Array.from({ length: 40 }, (_, round) =>
    round % 2 ? ([10n * US, 700n * US] as const) : ([900n * US, 10n * US] as const),
  )
  for (const ahead of [1_230n * US, -1_230n * US, 3_600_000_000n * US, -5_000_000n * US]) {
    const { correction, rounds } = exchange(ahead, trips)
    expect(rounds).toBe(16)
    const error = correction - ahead
    expect(error < 0n ? -error : error).toBeLessThanOrEqual(10n * US)
  }
})

test("a Worker that never gets a quick round stops asking", () => {
  const slow = Array.from({ length: 40 }, () => [2_000n * US, 3_000n * US] as const)
  const { rounds, open, correction } = exchange(0n, slow)
  expect({ rounds, open, correction }).toEqual({ rounds: 16, open: false, correction: 0n })
})
