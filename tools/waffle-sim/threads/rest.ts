/** Longer than a change of actors takes. */
const NAP_MS = 50
const BREAK_BYTES = 1024
/** Kept, so that no compiler leaves the allocation out. */
const kept: { garbage?: ArrayBuffer } = {}
/**
 * How the threads of the simulator itself sleep: `Atomics.wait` in naps, so whoever calls looks again. A thread that sleeps in the
 * middle of its own garbage collection can stop all others in JavaScriptCore. The small buffer makes the engine go on with it.
 */
export function rest(words: Int32Array, at: number, value: number): void {
  if (Atomics.wait(words, at, value, NAP_MS) === "timed-out")
    kept.garbage = new ArrayBuffer(BREAK_BYTES)
}
