/**
 * How a Worker sleeps. Everything that blocks goes through here. In JavaScriptCore a Worker that falls asleep in the
 * middle of its own garbage collection holds up every other Worker that has to collect, or makes an instance, until it
 * wakes. Main's steps wake it now and then to allocate, which lets the collection end.
 */
import { MessageChannelConstructor } from "../../../../../proc/intrinsics/channels.ts"
import { isJavaScriptCore, sleepInSteps } from "../../../../../proc/intrinsics/core.ts"

/** Longest step. A page can stand still for that long, so main's 10 s are too much. In main this would be a parameter. */
const LONGEST_MS = 1000
const nativeWait = Atomics.wait

type Wait = Parameters<typeof sleepInSteps>[0]
/** Exported for its test, with a wait and a clock of its own. */
export const inSteps = (wait: Wait, now: () => number): Wait =>
  sleepInSteps((words, at, expected, ms) => wait(words, at, expected, Math.min(ms ?? Infinity, LONGEST_MS)), now)
const sleepHere = (isJavaScriptCore ? inSteps(nativeWait as Wait, () => performance.now()) : nativeWait) as typeof nativeWait

/**
 * Stops this Worker while the word at `at` is `expected`, until somebody notifies it, for `limitMs` at the most. With a
 * limit above a second it can end early, so whoever calls it looks again. Whoever wakes it changes the word first.
 */
export function sleep(words: Int32Array, at: number, expected: number, limitMs = Infinity): void {
  sleepHere(words, at, expected, limitMs)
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
