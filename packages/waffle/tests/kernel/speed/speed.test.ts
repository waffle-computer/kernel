/** Whether the speed check finds what it says it finds, with rounds that are made up. */
import { describe, expect, test } from "bun:test"
import { type Compared, SHORT, RowSeries, Verdict } from "./comparison.ts"
import { requestFrom } from "./request.ts"
import { ROWS } from "./rows.ts"
import { usedSince } from "./worker-time.ts"

const ROW = ROWS[0]!
const MOST_ROUNDS = 500
const TRIES = 400
/** Of the logarithm of one time, and as wide again three times in twenty, as on a busy machine. */
const SCATTER = 0.08
const WIDE = 0.15

/** The same numbers in every run. */
function dice(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 48_271) % 2_147_483_647
    return state / 2_147_483_647
  }
}
function comparison(factor: number, roll: () => number, waiting = 0): Compared {
  const normal = (): number => Math.sqrt(-2 * Math.log(roll())) * Math.cos(2 * Math.PI * roll())
  const time = (): number => Math.exp(SCATTER * normal() * (roll() < WIDE ? 3 : 1))
  const series = new RowSeries(ROW)
  for (let round = 0; round < MOST_ROUNDS && !series.isDone(SHORT.share); round++) {
    const [before, after] = [time(), time() * factor]
    series.add([[{ cpu: before, ms: before }], [{ cpu: after, ms: after + waiting }]])
  }
  return series.result()
}
function shareOf(verdict: Verdict, factor: number): number {
  const roll = dice(7)
  const results = Array.from({ length: TRIES }, () => comparison(factor, roll).verdict)
  return results.filter((one) => one === verdict).length / TRIES
}

describe("rounds", () => {
  test("equal sides are hardly ever called different", () => {
    expect(shareOf(Verdict.Same, 1)).toBeGreaterThan(0.98)
  })
  test("a loss of 10% is found, and so is a gain", () => {
    expect(shareOf(Verdict.Slower, 1.1)).toBeGreaterThan(0.85)
    expect(shareOf(Verdict.Faster, 1 / 1.1)).toBeGreaterThan(0.85)
  })
  test("a large loss needs few rounds", () => {
    const { verdict, rounds, used } = comparison(3, dice(7))
    expect(verdict).toBe(Verdict.Slower)
    expect(rounds).toBeLessThan(12)
    expect(used.ratio).toBeCloseTo(3, 0)
  })
  test("too few rounds say nothing", () => {
    const series = new RowSeries(ROW)
    series.add([[{ cpu: 1, ms: 1 }], [{ cpu: 9, ms: 9 }]])
    expect(series.isDone(SHORT.share)).toBe(false)
    expect(series.result().verdict).toBe(Verdict.Same)
  })
  test("waiting counts, though no Worker uses time for it", () => {
    const { verdict, used, passed } = comparison(1, dice(7), 1)
    expect(verdict).toBe(Verdict.Slower)
    expect(used.verdict).toBe(Verdict.Same)
    expect(passed.verdict).toBe(Verdict.Slower)
  })
})

test("a Worker of the last page that ends meanwhile takes no time from the others", () => {
  const before = new Map([
    ["last page", 50],
    ["last page, as it is read", 50],
    ["this page", 10],
  ])
  const now = new Map([
    ["last page, as it is read", 0],
    ["this page", 14],
    ["a new one", 3],
  ])
  expect(usedSince(before, now)).toBe(7)
})

describe("the words of the command", () => {
  test("name the sides, the form and the rows", () => {
    expect(requestFrom(["before=abc,today", "long", "clear"])).toMatchObject({
      befores: ["abc", "today"],
      after: "here",
      aim: { share: 0.03 },
      words: ["clear"],
    })
  })
  test("have to name a side to compare with", () => {
    expect(() => requestFrom(["clear"])).toThrow("before=COMMIT")
  })
})
