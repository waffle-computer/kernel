/** All that programs from outside try, by what they try. */
import type { Attempt } from "./attempt.ts"
import { CALLS } from "./calls.ts"
import { LOOPS } from "./loops.ts"
import { SHAPES } from "./shapes.ts"

export const ATTEMPTS: Readonly<Record<string, readonly Attempt[]>> = {
  loops: LOOPS,
  calls: CALLS,
  shapes: SHAPES,
}
