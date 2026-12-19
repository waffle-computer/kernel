// Gives a guest Worker a heap that takes long to collect. Before the first sleep after `arm()` it
// makes garbage for a random while, so that it often falls asleep in the middle of a collection.
// Import it before any runtime module, which captures `Atomics.wait` when it loads.
import { ASLEEP } from "./heavy-heap-channel.js"

interface Node {
  readonly next: Node | undefined
}
/** One long list, because a collector cannot share the marking of it among threads. */
const LIVE_NODES = 1_000_000
const GARBAGE_AT_ONCE = 200_000
const LEAST_MS = 50
const RANDOM_MS = 400

type Wait = (...args: Parameters<typeof Atomics.wait>) => ReturnType<typeof Atomics.wait>
const wait = Atomics.wait
const asleep = new BroadcastChannel(ASLEEP)
let live: Node | undefined
let armed = false

export function arm(): void {
  armed = true
}

function makeGarbage(): void {
  for (let index = live ? LIVE_NODES : 0; index < LIVE_NODES; index++) live = { next: live }
  const end = performance.now() + LEAST_MS + Math.random() * RANDOM_MS
  let garbage: object[] = []
  while (performance.now() < end) {
    for (let index = 0; index < 1_000; index++) garbage.push({ index })
    if (garbage.length > GARBAGE_AT_ONCE) garbage = []
  }
}

const heavyWait: Wait = (...args) => {
  if (armed) {
    armed = false
    makeGarbage()
    asleep.postMessage(String(args[3]))
  }
  return Reflect.apply(wait, Atomics, args)
}
Atomics.wait = heavyWait as typeof Atomics.wait
