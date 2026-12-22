/** The fast TypeScript version with a hook at every store, so that a test can end it there in a real Worker. */
import { after, type Mishap } from "../../core-rust/checked.ts"
import { fast } from "./fast.ts"
import type { Version } from "./five.ts"

/** There is one version in each Worker. */
let onStep: (() => void) | undefined
export const fastChecked: Version = { name: "ts-checked", start: (calls) => fast.start(calls, () => onStep?.()) }

/** Let this Worker meet a mishap at a later step of a call, as `CheckedCore.arm` does. */
export function arm(words: Int32Array, worker: number, steps: number, mishap: Mishap): void {
  onStep = after(steps, mishap, words, worker, disarm)
}
export function disarm(): void {
  onStep = undefined
}
