/** The fast TypeScript version with a hook at every store, so that a test can end it there in a real Worker. */
import { raise } from "../../abi/trap.ts"
import { Mishap, stuckAt } from "../../core-rust/core.ts"
import { fast } from "./fast.ts"
import type { Version } from "./five.ts"

/** There is one version in each Worker. */
let onStep: (() => void) | undefined
export const fastChecked: Version = { name: "ts-checked", start: (calls) => fast.start(calls, () => onStep?.()) }

/** Let this Worker meet a mishap at a later step of a call, as `RustCore.arm` does. */
export function arm(words: Int32Array, worker: number, steps: number, mishap: Mishap): void {
  let left = steps
  onStep = () => {
    if (left-- > 0) return
    onStep = undefined
    if (mishap === Mishap.TRAP) throw raise()
    const at = stuckAt(worker)
    Atomics.store(words, at, 1)
    for (;;) Atomics.wait(words, at, 1)
  }
}
export function disarm(): void {
  onStep = undefined
}
