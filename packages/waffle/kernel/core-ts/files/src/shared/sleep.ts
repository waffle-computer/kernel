/**
 * How a Worker sleeps. Everything that blocks goes through here. In JavaScriptCore a Worker that falls asleep in the
 * middle of its own garbage collection holds up every other Worker that has to collect, or makes an instance, until it
 * wakes. Main's steps wake it now and then to allocate, which lets the collection end.
 */
import { MessageChannelConstructor } from "../../../../../proc/intrinsics/channels.ts"
import { kernelWait } from "../../../../../proc/intrinsics/core.ts"

/**
 * Stops this Worker while the word at `at` is `expected`, until somebody notifies it, for `limitMs` at the most. With a
 * limit above a second it can end early, so whoever calls it looks again. Whoever wakes it changes the word first.
 */
export function sleep(words: Int32Array, at: number, expected: number, limitMs = Infinity): void {
  kernelWait(words, at, expected, limitMs)
}

/** Longer than a message takes in a page that has nothing else to do. */
const LATE_MS = 50
/**
 * A page can't sleep. This lets it do other things and comes back as soon as they are done. A message does it, not a timer: timers
 * come some milliseconds late, and in a hidden page up to a second. When WebKit's network process ends, all channels fall silent.
 */
export function nextTurn(): Promise<void> {
  const { port1, port2 } = new MessageChannelConstructor()
  const { promise, resolve } = Promise.withResolvers<void>()
  const late = setTimeout(goOn, LATE_MS)
  function goOn(): void {
    clearTimeout(late)
    port1.close()
    resolve()
  }
  port1.onmessage = goOn
  port2.postMessage(null)
  return promise
}
