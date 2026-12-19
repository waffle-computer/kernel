// Every blocking wait of a Worker goes through `sleep`, also one that a guest asked for. See
// "A sleeping Worker holds up garbage collection" in plans/browser-workarounds.md.

type Wait = (
  view: Int32Array | BigInt64Array,
  index: number,
  expected: number | bigint,
  timeout?: number,
) => ReturnType<typeof Atomics.wait>

const nativeWait = Atomics.wait as Wait
const Garbage = Uint8Array
const min = Math.min

/** The first sleep between two allocations, and the longest one. Each is twice as long as the last. */
export const FIRST_SLEEP_MS = 16
export const LONGEST_SLEEP_MS = 10_000
/** One tick of the coarsest page clock. */
export const CLOCK_TICK_MS = 1
/** More than JavaScriptCore serves from a free list. */
const GARBAGE_BYTES = 1024

/** Only JavaScriptCore, which Bun runs on too, puts this property on its errors. */
export const isJavaScriptCore = Object.hasOwn(new Error(), "sourceURL")
/** Kept, so that no compiler can leave the allocation out. */
let garbage: Uint8Array | undefined

/** The last allocation, for a test that makes sure there was one. */
export const lastGarbage = (): Uint8Array | undefined => garbage

/** `wait`, interrupted to allocate at growing intervals. `now` may be a coarse clock. */
export function sleepInSteps(wait: Wait, now: () => number): Wait {
  return (view, index, expected, timeout) => {
    const limit = timeout === undefined || timeout !== timeout ? Infinity : timeout
    const start = now()
    const first = wait(view, index, expected, min(limit, FIRST_SLEEP_MS))
    if (first !== "timed-out" || limit <= FIRST_SLEEP_MS) return first
    for (let step = FIRST_SLEEP_MS * 2; ; step = min(step * 2, LONGEST_SLEEP_MS)) {
      // JavaScriptCore looks here whether a collection waits for this thread.
      garbage = new Garbage(GARBAGE_BYTES)
      // Both readings can be a tick off. With one more the wait never ends early.
      const left = limit - (now() - start) + CLOCK_TICK_MS
      const result = wait(view, index, expected, min(left, step))
      // The word changed between two sleeps. Whoever changed it meant to wake this waiter.
      if (result === "not-equal") return "ok"
      if (result === "ok" || left <= step) return result
    }
  }
}

const inSteps = sleepInSteps(nativeWait, performance.now.bind(performance))

/**
 * `Atomics.wait`. In JavaScriptCore a Worker that falls asleep in the middle of its own garbage
 * collection keeps the collector's helper threads until it wakes. A page that has to collect then
 * stands still for as long. So there the wait wakes now and then to allocate, which lets the
 * collection end.
 *
 * Nobody waits on the word between two sleeps, so a bare `notify` is lost there. In every engine a
 * waiter can miss one just before it falls asleep, so a correct program changes the word first, and
 * then the next sleep returns at once. A waiter also loses its place in the line when it wakes.
 */
export const sleep: Wait = (view, index, expected, timeout) =>
  !isJavaScriptCore || (timeout !== undefined && timeout <= FIRST_SLEEP_MS)
    ? nativeWait(view, index, expected, timeout)
    : inSteps(view, index, expected, timeout)
