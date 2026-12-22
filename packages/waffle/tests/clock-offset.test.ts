import { expect, test } from "bun:test"
import { ClockOffset } from "../core/control/clock-offset.js"

const US = 1_000n
const BUDGET_NS = 5_000n * US
const CLOSE_NS = 100n * US
type Trip = readonly [out: bigint, back: bigint]

/** Exchange rounds with a reference `ahead` of this clock; `trips` are each way's delays. */
function exchange(ahead: bigint, trips: readonly Trip[]) {
  const offset = new ClockOffset(BUDGET_NS)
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
  return { correction: offset.correction, open: offset.open, rounds, error: offset.error }
}

function distance(a: bigint, b: bigint): bigint {
  return a > b ? a - b : b - a
}

test("one quick round is enough, and clocks that are close are left alone", () => {
  const trips = Array.from({ length: 4 }, (): Trip => [20n * US, 30n * US])
  expect(exchange(0n, trips)).toMatchObject({ correction: 0n, open: false, rounds: 1 })
})

const SKEWS = [1_230n * US, -1_230n * US, 3_600_000_000n * US, -5_000_000n * US]

test("a clock that is off is corrected to within half the closest bounds", () => {
  const trips: Trip[] = [
    [900n * US, 10n * US],
    [10n * US, 700n * US],
  ]
  for (const ahead of SKEWS)
    expect(exchange(ahead, trips)).toEqual({
      correction: ahead,
      open: false,
      rounds: 2,
      error: 50n * US,
    })
})

test("slow rounds are asked past until one bounds the clock closely", () => {
  const trips = Array.from({ length: 4 }, (): Trip => [100n * US, 900n * US]).concat([
    [20n * US, 30n * US],
  ])
  for (const ahead of SKEWS) {
    const { correction, open, rounds } = exchange(ahead, trips)
    expect({ open, rounds }).toEqual({ open: false, rounds: 5 })
    expect(distance(correction, ahead)).toBeLessThanOrEqual(CLOSE_NS)
  }
})

test("once the budget is spent the best bounds so far count, and the first answer is free", () => {
  const start: Trip = [400_000n * US, 100n * US]
  const slow = Array.from({ length: 40 }, (): Trip => [2_000n * US, 3_000n * US])
  expect(exchange(0n, [start].concat(slow))).toMatchObject({
    correction: 0n,
    open: false,
    rounds: 2,
  })
  const ahead = 20_000n * US
  const off = exchange(ahead, [start].concat(slow))
  expect(off).toMatchObject({ open: false, rounds: 2 })
  expect(distance(off.correction, ahead)).toBeLessThanOrEqual(off.error)
})

test("a comparison cut short never leaves a clock further off than it was", () => {
  const slow = Array.from({ length: 2 }, (): Trip => [10n * US, 10_000n * US])
  // 60 us ahead: the middle of these bounds would put the clock 4.995 ms behind.
  const slightly = exchange(-60n * US, slow)
  expect(slightly).toMatchObject({ open: false, rounds: 2, correction: -10n * US })
  const trips = [slow, slow.map(([out, back]): Trip => [back, out])]
  for (const ahead of SKEWS.concat([60n * US, -60n * US, 6_000n * US, -6_000n * US]))
    for (const each of trips) {
      const { correction, error } = exchange(ahead, each)
      const left = distance(correction, ahead)
      expect(left).toBeLessThanOrEqual(distance(0n, ahead))
      expect(left).toBeLessThanOrEqual(error)
    }
})

test("coarse readings do not push a comparison cut short past the true offset", () => {
  const offset = new ClockOffset(1n)
  // This clock is 10 us behind, but readings rounded down by up to 20 us claim 25 us at least.
  offset.add(0n, 10_000n * US, 9_975n * US)
  offset.add(20_000n * US, 30_000n * US, 29_975n * US)
  expect(offset.open).toBe(false)
  expect(offset.correction).toBe(0n)
})

test("an offset near the coarsening still closes", () => {
  const trips = Array.from({ length: 4 }, (): Trip => [50n * US, 50n * US])
  for (const ahead of [30n * US, 40n * US, 60n * US, -45n * US])
    expect(exchange(ahead, trips)).toMatchObject({ open: false, rounds: 1 })
})

/** A coarse timer's reading, rounded down to 20 us. */
function coarse(ns: bigint): bigint {
  return (ns / (20n * US)) * 20n * US
}

test("two Workers whose timers are coarsened agree within 200 us once both have closed", () => {
  const readings = [
    { ahead: -115n * US, at: [115n, 115n, 180n] },
    { ahead: 115n * US, at: [285n, 360n, 363n] },
  ].map(({ ahead, at }) => {
    const local = (actual: bigint) => coarse(actual * US + ahead)
    const offset = new ClockOffset(BUDGET_NS)
    const [before, answered, after] = at as [bigint, bigint, bigint]
    offset.add(local(before), coarse(answered * US), local(after))
    for (let actual = after; offset.open; actual += 40n)
      offset.add(local(actual), coarse((actual + 20n) * US), local(actual + 40n))
    expect(offset.error).toBeLessThanOrEqual(CLOSE_NS)
    return local(400n) + offset.correction
  })
  expect(distance(readings[0]!, readings[1]!)).toBeLessThanOrEqual(2n * CLOSE_NS)
})
