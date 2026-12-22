/** A hook at every store of the calls in `core/`, so that a test can end a real Worker there. */
import { after, type Mishap } from "./mishap.ts"

/** There is one kernel in each Worker. */
let onStep: (() => void) | undefined
export const stepped = (): void => onStep?.()

/** Let this Worker meet a mishap at a later step of a call. */
export function arm(words: Int32Array, worker: number, steps: number, mishap: Mishap): void {
  onStep = after(steps, mishap, words, worker, disarm)
}
export function disarm(): void {
  onStep = undefined
}
