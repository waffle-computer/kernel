import { expect, test } from "bun:test"
import { pageWaits } from "../proc/intrinsics/page-waits.ts"

type NativeWaitAsync = Parameters<typeof pageWaits>[0]
const native = (Atomics as unknown as { waitAsync: NativeWaitAsync }).waitAsync
const NOTIFIED = "ok"
const STILL_WAITING = "still waiting"

function page() {
  let ended: (() => void) | undefined
  const wait = pageWaits(native, (callback) => (ended = callback))
  return { wait, end: () => ended!() }
}
const words = () => new Int32Array(new SharedArrayBuffer(16))
/** What the wait returned, or `STILL_WAITING` when a later task finds it unfinished. */
function outcome(result: ReturnType<NativeWaitAsync>): Promise<string> | string {
  if (!result.async) return result.value
  return Promise.race([
    result.value,
    new Promise<string>((resolve) => setTimeout(resolve, 20, STILL_WAITING)),
  ])
}

test("the end of a page ends its unfinished waits", async () => {
  const { wait, end } = page()
  const word = words()
  const wide = new BigInt64Array(new SharedArrayBuffer(32), 8)
  const waits = [wait(word, 1, 0), wait(word, 3, 0, 60_000), wait(wide, 2, 0n)]
  expect(await Promise.all(waits.map(outcome))).toEqual(Array(3).fill(STILL_WAITING))
  end()
  expect(await Promise.all(waits.map(outcome))).toEqual(Array(3).fill(NOTIFIED))
})

test("a loop woken by the end of its page stops at its next wait", async () => {
  const { wait, end } = page()
  const word = words()
  let rounds = 0
  const loop = async () => {
    for (;;) {
      rounds++
      await wait(word, 0, 0).value
    }
  }
  void loop()
  end()
  expect(await outcome(wait(word, 0, 0))).toBe(STILL_WAITING)
  expect(rounds).toBe(2)
  expect(Atomics.notify(word, 0)).toBe(0)
})

test("a page's waits otherwise behave like native ones", async () => {
  const { wait } = page()
  const word = words()
  expect(wait(word, 0, 1)).toEqual({ async: false, value: "not-equal" })
  expect(wait(word, 0, 0, 0)).toEqual({ async: false, value: "timed-out" })
  expect(await wait(word, 0, 0, 5).value).toBe("timed-out")
  const waiting = wait(word, 0, 0)
  expect(Atomics.notify(word, 0)).toBe(1)
  expect(await waiting.value).toBe(NOTIFIED)
})

test("the end of a page does not wake a word whose wait has finished", async () => {
  const { wait, end } = page()
  const word = words()
  const finished = wait(word, 0, 0)
  Atomics.notify(word, 0)
  await finished.value
  const other = native(word, 0, 0)
  end()
  expect(await outcome(other)).toBe(STILL_WAITING)
  Atomics.notify(word, 0)
})

test("a realm that is not a page keeps the native wait", () => {
  expect(pageWaits(native, undefined)).toBe(native)
})
