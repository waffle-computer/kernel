import { fc } from "../simulator.ts"
import { Counted, Victim, type Crash } from "./site.ts"

/** A torn write keeps less than a block. */
const MAX_KEPT = 4096

/** About how many steps of each kind a page takes in a life, and what is worth hitting of them. */
const STEPS: Readonly<Record<Counted, number>> = {
  [Counted.EVERY]: 200,
  [Counted.CHANGES]: 60,
  [Counted.NAMES]: 12,
  [Counted.REFUSED]: 2,
  [Counted.CATALOG]: 6,
  [Counted.PROMISED]: 5,
}

const DEATHS: readonly Counted[] = [
  Counted.EVERY,
  Counted.CHANGES,
  Counted.NAMES,
  Counted.PROMISED,
  Counted.PROMISED,
]

/** Which steps a crash of each kind may tell something new at. */
const MOMENTS: Readonly<Record<Victim, readonly Counted[]>> = {
  [Victim.CLIENT]: DEATHS.concat(Counted.CATALOG, Counted.CATALOG),
  [Victim.PAGE]: DEATHS,
  [Victim.KERNEL]: DEATHS,
  [Victim.DATA]: [Counted.EVERY, Counted.REFUSED, Counted.REFUSED],
  [Victim.PROOF]: [Counted.EVERY],
}

/** Mostly less than any write has, so that the write is torn. */
const kept = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(0, 1, 100, 100) },
  { weight: 1, arbitrary: fc.nat({ max: MAX_KEPT }) },
)

/** One of `victims` crashes, at a rare kind of step as often as at any. */
export function crashInput(victims: readonly Victim[]): fc.Arbitrary<Crash> {
  const moment = fc
    .constantFrom(...victims)
    .chain((victim) => fc.constantFrom(...MOMENTS[victim]).map((counted) => ({ victim, counted })))
  return moment.chain(({ victim, counted }) =>
    fc.record({
      victim: fc.constant(victim),
      counted: fc.constant(counted),
      step: fc.integer({ min: 1, max: STEPS[counted] }),
      kept,
    }),
  )
}
