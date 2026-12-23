/** What a test lets happen to a Worker in the middle of a call. */
import { raise } from "../../abi/trap.ts"
import { Doing, W, WORKER_BASE } from "../kernel/layout.ts"

export const Mishap = { TRAP: "trap", STUCK: "stuck" } as const
export type Mishap = (typeof Mishap)[keyof typeof Mishap]
/** Where a Worker says that it stands still, as `Doing.Stuck`. */
export const stuckAt = (worker: number): number => WORKER_BASE + worker * W.WORDS + W.Doing

/** How a stack names a function of a Wasm module: in browsers, and in Bun. */
const IN_WASM = /wasm-function|^\s*at unknown$/m
/** Whether a program called what runs now. The Worker opens files of its own here too, and no trap ends those. */
function isCalledByProgram(): boolean {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 100
  const { stack = "" } = new Error()
  Error.stackTraceLimit = limit
  return IN_WASM.test(stack)
}
/** A step function that lets everything pass until `steps` have gone by. It calls `disarm` before the mishap. */
export function after(steps: number, mishap: Mishap, words: Int32Array, worker: number, disarm: () => void): () => void {
  let left = steps
  return () => {
    if (left-- > 0 || (mishap === Mishap.TRAP && !isCalledByProgram())) return
    disarm()
    if (mishap === Mishap.TRAP) throw raise()
    const at = stuckAt(worker)
    Atomics.store(words, at, Doing.Stuck)
    for (;;) Atomics.wait(words, at, Doing.Stuck)
  }
}
