/**
 * A Worker that was told to stop can still win the lock once. Whoever waits may take it over in that moment, and then the one
 * that stops must not give it back: two Workers would change the tables at the same time.
 */
import { expect, test } from "bun:test"
import { Hand } from "./cases.ts"
import { newWorker, WORKER } from "./world.ts"

class Stopped extends Error {}
const CALLS: Readonly<Record<string, (hand: Hand) => unknown>> = {
  "dup": (hand) => hand.world.five.dup(0, 5, 0),
  "close": (hand) => hand.world.five.close(0),
}

for (const [name, call] of Object.entries(CALLS)) {
  test(`${name} of a Worker that stops leaves the lock to the one that took it over`, () => {
    const hand = new Hand(false)
    const { kernel: { memory }, at, tasks } = hand.world
    hand.open("/etc")
    const waiting = hand.other.kernel.mutex
    let takenOver = 0
    const doomed = newWorker(memory, at, WORKER, tasks, () => {
      if (takenOver > 0 || waiting.holder !== WORKER + 1) return
      waiting.take()
      takenOver++
    })
    doomed.kernel.mutex.onRetired = () => { throw new Stopped() }
    waiting.retire(WORKER + 1)
    expect(() => call(hand.with(doomed))).toThrow(Stopped)
    expect(takenOver).toBe(1)
    expect(waiting.held()).toBe(true)
  })
}
