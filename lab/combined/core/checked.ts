/** Mishaps at the steps of calls, with the build for tests. */
import { whenStepped } from "../../../packages/waffle/tests/kernel/core/when-stepped.ts"
import { after, type Mishap } from "./mishap.ts"

/** Let this Worker meet a mishap at a later step of a call. */
export function arm(words: Int32Array, worker: number, steps: number, mishap: Mishap): void {
  whenStepped(after(steps, mishap, words, worker, disarm))
}
export function disarm(): void {
  whenStepped(undefined)
}
