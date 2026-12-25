/** When a page starts another Worker after one was lost or did not start, and what it tells of that. The clock is played. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { WorkerStarts } from "../../../kernel/page/worker-starts.ts"
import { PlayedClock } from "./played.ts"

const SHORT_MS = 250
const LONGEST_MS = 10_000
const GROWING = [SHORT_MS, 500, 1000, 2000, 4000, 8000, LONGEST_MS, LONGEST_MS]
const LOST = new Error("lost")
const FAILED = new Error("did not start")

let clock: PlayedClock
let starts: WorkerStarts
beforeEach(() => {
  clock = new PlayedClock()
  starts = new WorkerStarts()
})
afterEach(() => clock.end())

/** The pause is over after so long, and not a moment before. */
function waits(ms: number): void {
  clock.now += ms - 1
  expect(starts.isPossible).toBe(false)
  clock.now += 1
  expect(starts.isPossible).toBe(true)
}

test("a page can start Workers at once until something goes wrong", () => {
  expect(starts.isPossible).toBe(true)
  starts.succeeded()
  expect(starts.isPossible).toBe(true)
})
test.each([
  ["is lost as soon as it is ready", () => (starts.succeeded(), starts.lost(LOST)), LOST],
  ["does not start", () => starts.failed(FAILED), FAILED],
])("when each Worker %s, the pause doubles up to the longest one", (_what, end, error) => {
  const told = GROWING.map((ms) => {
    const news = end()
    waits(ms)
    return news
  })
  expect(told.slice(0, 6)).toEqual([error, ...Array(5).fill(undefined)])
  expect(told.slice(6).map(String)).toEqual(
    [7, 8].map(
      (row) =>
        `Error: ${row} Workers in a row have ended or could not be started. The last one: ${error.message}`,
    ),
  )
  expect((told[6] as Error).cause).toBe(error)
})
test("the pause is short again only after a Worker that has lived for longer than the longest one", () => {
  for (const ms of [SHORT_MS, 500]) {
    starts.failed(FAILED)
    waits(ms)
  }
  starts.succeeded()
  clock.now += LONGEST_MS
  expect(starts.lost(LOST)).toBeUndefined()
  waits(1000)
  starts.succeeded()
  clock.now += LONGEST_MS + 1
  expect(starts.lost(LOST)).toBe(LOST)
  waits(SHORT_MS)
})
test("a Worker that has lived for long before the others doesn't make their pause short", () => {
  starts.succeeded()
  clock.now += LONGEST_MS + 1
  for (const ms of GROWING) {
    starts.lost(LOST)
    waits(ms)
    starts.succeeded()
  }
})
test("Workers that end together count, but their pause is that of one", () => {
  expect([1, 2, 3].map(() => starts.lost(LOST))).toEqual([LOST, undefined, undefined])
  waits(SHORT_MS)
  starts.lost(LOST)
  waits(500)
})
test("only starts that fail give the next one longer, until one succeeds", () => {
  starts.lost(LOST)
  starts.failed(FAILED)
  starts.failed(FAILED)
  expect(starts.failures).toBe(2)
  starts.succeeded()
  expect(starts.failures).toBe(0)
})
test("a page that has to be loaded again starts no more", () => {
  starts.giveUp()
  starts.succeeded()
  expect(starts.isPossible).toBe(false)
})
