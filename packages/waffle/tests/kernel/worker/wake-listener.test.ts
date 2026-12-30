/** A Worker that takes part in the event loop hears of what others do, until it stops. */
import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { WakeListener } from "../../../kernel/worker/wake-listener.ts"
import { nextTurn } from "../../../kernel/tables/sleep.ts"

const LONG_MS = 10_000
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

function listenerOf(onWake: (listener: WakeListener) => void = () => {}) {
  const words = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  let wakes = 0
  const kernel = {
    words,
    workerWakeAt: 0,
    get workerWake() {
      return Atomics.load(words, 0)
    },
  }
  const listener = new WakeListener(kernel, () => {
    wakes++
    listener.changed()
    onWake(listener)
  })
  listener.open()
  return { listener, words, wakes: () => wakes }
}
/** How many wait for a change of the word. An unfinished wait keeps the shared memory and the host. */
const waitersOf = (words: Int32Array): number => Atomics.notify(words, 0)

test("one that has stopped waits for nothing, has no timer and hears nothing", async () => {
  const [stopped, other] = [listenerOf(), listenerOf()]
  stopped.listener.close()
  expect([waitersOf(stopped.words), waitersOf(other.words)]).toEqual([0, 1])
  other.listener.close()
  expect(jest.getTimerCount()).toBe(0)
  jest.advanceTimersByTime(LONG_MS)
  await nextTurn()
  expect([stopped.wakes(), waitersOf(stopped.words), jest.getTimerCount()]).toEqual([0, 0, 0])
})
test("one that stops while it hears of something doesn't begin to wait after it", async () => {
  const { words, wakes } = listenerOf((listener) => listener.close())
  Atomics.add(words, 0, 1)
  Atomics.notify(words, 0)
  while (wakes() === 0) await nextTurn()
  await nextTurn()
  expect([wakes(), waitersOf(words), jest.getTimerCount()]).toEqual([1, 0, 0])
})
