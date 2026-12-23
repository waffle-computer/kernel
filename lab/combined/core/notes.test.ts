/**
 * The page leaves a note, for example Ctrl-C or a new window size, when somebody else has the lock. Whoever gives the lock
 * back has to look for one, and serve it when the lock is free again.
 */
import { expect, test } from "bun:test"
import { G } from "../kernel/layout.ts"
import { Hand } from "./cases.ts"

const nothing = (): void => {}
const CALLS: Readonly<Record<string, readonly [prepare: (hand: Hand) => unknown, call: (hand: Hand) => unknown]>> = {
  "open": [nothing, (hand) => hand.open("/etc")],
  "make a file": [nothing, (hand) => hand.open("/open/new-one", { flags: 1, write: true })],
  "dup": [(hand) => hand.open("/etc"), (hand) => hand.world.five.dup(0, 5, 0)],
  "close": [(hand) => hand.open("/etc"), (hand) => hand.world.five.close(0)],
  "close what the kernel has to close": [(hand) => hand.open("/open/new-one", { flags: 1, write: true }), (hand) => hand.world.five.close(0)],
}

for (const [name, [prepare, call]] of Object.entries(CALLS)) {
  test(`${name} serves the page's note once it has given the lock back`, () => {
    const hand = new Hand(false)
    const { files, kernel: { mutex, words } } = hand.world
    prepare(hand)
    const holders: number[] = []
    mutex.onDropped = () => {
      if (words[G.Notes] === 0) return
      holders.push(mutex.holder)
      words[G.Notes] = 0
    }
    // The store has the same lock, and `install.ts` connects it like this.
    files.lock.onDropped = mutex.onDropped
    words[G.Notes] = 1
    call(hand)
    expect(holders).toEqual([0])
  })
}
