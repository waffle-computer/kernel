/** What a test lets happen to a Worker in the middle of a call. */
import { raise } from "../../abi/trap.ts"
import { Doing, W, WORKER_BASE } from "../../../packages/waffle/kernel/core-ts/combined/kernel/layout.ts"

/** An `ERROR` is one of JavaScript, which a program could catch if it came that far. */
export const Mishap = { TRAP: "trap", ERROR: "error", STUCK: "stuck" } as const
export type Mishap = (typeof Mishap)[keyof typeof Mishap]
/** Where a Worker says that it stands still, as `Doing.Stuck`. */
export const stuckAt = (worker: number): number => WORKER_BASE + worker * W.WORDS + W.Doing

/** How a stack names a function of a Wasm module: in browsers, and in Bun. */
const IN_WASM = /wasm-function|^\s*at unknown$/m
/**
 * `depth`: the host itself calls a core in Wasm, for `fork` or the end of a process, so its frames are not a program's.
 * `traps`: how many there were. Each may leave the lock with this Worker, until its next change takes the unfinished one back.
 */
export const ownWork = { depth: 0, traps: 0 }
/** What called the first Wasm in a stack. */
function behindCore(stack: string): string {
  const lines = stack.split("\n")
  const first = lines.findIndex((line) => IN_WASM.test(line))
  const next = lines.findIndex((line, i) => i > first && !IN_WASM.test(line))
  return first < 0 || next < 0 ? "" : lines.slice(next).join("\n")
}
/** Whether a program called what runs now. The Worker opens files of its own here too, and no trap ends those. */
function isCalledByProgram(): boolean {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 100
  const { stack = "" } = new Error()
  Error.stackTraceLimit = limit
  return IN_WASM.test(ownWork.depth > 0 ? behindCore(stack) : stack)
}
/** A step function that lets everything pass until `steps` have gone by. It calls `disarm` before the mishap. */
export function after(steps: number, mishap: Mishap, words: Int32Array, worker: number, disarm: () => void): () => void {
  let left = steps
  return () => {
    if (left-- > 0 || (mishap !== Mishap.STUCK && !isCalledByProgram())) return
    disarm()
    ownWork.traps++
    if (mishap === Mishap.TRAP) throw raise()
    if (mishap === Mishap.ERROR) throw new TypeError("a mishap")
    const at = stuckAt(worker)
    Atomics.store(words, at, Doing.Stuck)
    for (;;) Atomics.wait(words, at, Doing.Stuck)
  }
}
