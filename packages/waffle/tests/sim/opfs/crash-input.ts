import { fc } from "../simulator.ts"
import { Counted, type Crash, type Victim } from "./site.ts"

/** A write of a block is torn, and one of a few words may be. */
const MAX_KEPT = 4096

/** About how many steps of each kind a page takes in a life. */
const STEPS: Readonly<Record<Counted, number>> = {
  [Counted.EVERY]: 200,
  [Counted.CHANGES]: 60,
  [Counted.NAMES]: 12,
  [Counted.REFUSED]: 4,
  [Counted.PROMISED]: 12,
}

/** A crash at any step of any kind, so that the rare kinds are hit as often as the others. */
export function crashInput(victims: readonly Victim[]): fc.Arbitrary<Crash> {
  return fc.constantFrom(...Object.values(Counted)).chain((counted) =>
    fc.record({
      victim: fc.constantFrom(...victims),
      counted: fc.constant(counted),
      step: fc.integer({ min: 1, max: STEPS[counted] }),
      kept: fc.oneof(fc.constantFrom(0, 1, 100), fc.nat({ max: MAX_KEPT })),
    }),
  )
}
