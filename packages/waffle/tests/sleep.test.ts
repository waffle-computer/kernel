import { expect, test } from "bun:test"
import {
  FIRST_SLEEP_MS,
  isJavaScriptCore,
  lastGarbage,
  LONGEST_SLEEP_MS,
  sleep,
  sleepInSteps,
} from "../proc/intrinsics/core.js"

type Result = ReturnType<typeof Atomics.wait>

const word = () => new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

/** A wait on a clock of its own: each call takes its whole timeout unless `results` ends it. */
function simulated(tickMs: number, start: number, results: readonly Result[] = []) {
  let time = start
  const sleeps: number[] = []
  const wait = sleepInSteps(
    (_view, _index, _expected, timeout = Infinity) => {
      const result = results[sleeps.length] ?? "timed-out"
      sleeps.push(timeout)
      if (result === "timed-out") time += timeout
      return result
    },
    () => Math.floor(time / tickMs) * tickMs,
  )
  return { wait, sleeps, slept: () => time - start }
}

for (const tickMs of [0.005, 1])
  for (const timeout of [16.5, 47.9, 100, 12_345.6, 3_600_000])
    test(`a wait of ${timeout} ms is never short and hardly longer with a clock of ${tickMs} ms`, () => {
      for (let start = 0; start < 1; start += 0.13) {
        const { wait, sleeps, slept } = simulated(tickMs, start)
        expect(wait(word(), 0, 0, timeout)).toBe("timed-out")
        expect(sleeps.length).toBeGreaterThan(1)
        expect(slept()).toBeGreaterThanOrEqual(timeout)
        // One tick of the clock either way and the one that makes up for it, however many steps.
        expect(slept()).toBeLessThan(timeout + 2.5)
      }
    })

test("the sleeps double up to the longest one", () => {
  const { wait, sleeps } = simulated(
    1,
    0,
    Array.from({ length: 12 }, () => "timed-out").concat("ok") as Result[],
  )
  expect(wait(word(), 0, 0)).toBe("ok")
  const doubled = Array.from({ length: 13 }, (_, step) => FIRST_SLEEP_MS * 2 ** step)
  expect(sleeps).toEqual(doubled.map((ms) => Math.min(ms, LONGEST_SLEEP_MS)))
})

test("only a further step checks for interruption, after its allocation", () => {
  const { wait, sleeps } = simulated(1, 0, ["timed-out", "timed-out", "ok"])
  let previous = lastGarbage()
  let checks = 0
  const interrupted = () => {
    expect(lastGarbage()).not.toBe(previous)
    previous = lastGarbage()
    return ++checks === 2
  }
  expect(sleep(word(), 0, 0, 0, interrupted)).toBe("timed-out")
  expect(checks).toBe(0)
  expect(wait(word(), 0, 0, Infinity, interrupted)).toBe("ok")
  expect(checks).toBe(2)
  expect(sleeps).toEqual([FIRST_SLEEP_MS, FIRST_SLEEP_MS * 2])
})

test("a word that changed between two sleeps wakes the waiter, one that differed before does not", () => {
  expect(simulated(1, 0, ["not-equal"]).wait(word(), 0, 0)).toBe("not-equal")
  expect(simulated(1, 0, ["timed-out", "not-equal"]).wait(word(), 0, 0)).toBe("ok")
  expect(simulated(1, 0, ["timed-out", "timed-out", "ok"]).wait(word(), 0, 0)).toBe("ok")
})

test("a wait without a number waits without a limit, as the native one does", () => {
  for (const timeout of [undefined, Number.NaN, Infinity]) {
    const { wait, sleeps } = simulated(1, 0, ["timed-out", "timed-out", "ok"])
    expect(wait(word(), 0, 0, timeout)).toBe("ok")
    expect(sleeps).toEqual([FIRST_SLEEP_MS, FIRST_SLEEP_MS * 2, FIRST_SLEEP_MS * 4])
  }
})

test("each wake allocates, also once the wait is hot", () => {
  const seen = new Set<unknown>()
  let calls = 0
  const wait = sleepInSteps(
    () => {
      seen.add(lastGarbage())
      return ++calls % 4 === 0 ? "ok" : "timed-out"
    },
    () => 0,
  )
  const cell = word()
  for (let round = 0; round < 50_000; round++) {
    if (round % 1_000 === 0) seen.clear()
    wait(cell, 0, 0)
    // Three allocations a round, and the one that the round before left.
    if (round % 1_000 === 0) expect(seen.size).toBe(4)
  }
})

test("a real long wait allocates and lasts as long as asked, a short one is the native wait", () => {
  expect(isJavaScriptCore).toBe(true)
  const before = lastGarbage()
  expect(sleep(word(), 0, 0, FIRST_SLEEP_MS)).toBe("timed-out")
  expect(lastGarbage()).toBe(before)
  const start = performance.now()
  expect(sleep(word(), 0, 0, 100)).toBe("timed-out")
  expect(performance.now() - start).toBeGreaterThanOrEqual(100)
  expect(lastGarbage()).not.toBe(before)
})

for (const notified of [true, false])
  test(`a changed word ends a wait in a later sleep ${notified ? "with" : "without"} a notify`, async () => {
    const cells = word()
    const source = `self.onmessage = ({ data }) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${FIRST_SLEEP_MS * 5})
      Atomics.store(data, 0, 1)
      ${notified ? "Atomics.notify(data, 0)" : ""}
    }`
    const url = URL.createObjectURL(new Blob([source], { type: "application/javascript" }))
    const worker = new Worker(url)
    try {
      worker.postMessage(cells)
      // Give the message a turn to leave before this thread blocks.
      await new Promise((resolve) => setTimeout(resolve, 1))
      expect(sleep(cells, 0, 0)).toBe("ok")
      expect(cells[0]).toBe(1)
    } finally {
      worker.terminate()
      URL.revokeObjectURL(url)
    }
  })
