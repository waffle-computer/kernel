/** A Worker of a program that has nothing to do for a while. */
import { WORD_BYTES } from "../../../kernel/tables/layout.ts"

export const rest = (ms: number): void => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(WORD_BYTES)), 0, 0, ms)
}
