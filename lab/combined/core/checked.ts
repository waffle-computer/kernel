/** Mishaps at the stores of the fast calls, with the option `stepped`. */
import { whenStepped } from "../../../packages/waffle/kernel/worker/stepped.ts"
import { after, type Mishap } from "./mishap.ts"

/** Let this Worker meet a mishap at a later step of a call. */
export function arm(words: Int32Array, worker: number, steps: number, mishap: Mishap): void {
  whenStepped(after(steps, mishap, words, worker, disarm))
}
export function disarm(): void {
  whenStepped(undefined)
}
