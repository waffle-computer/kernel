import { fc } from "../../engine.ts"
import { FixedCheck, LeftOutCheck, LeftOutWitness } from "./checks.ts"
import { type FixedInput, FixedSearch } from "./fixed-input.ts"
import { Gap, type LeftOutInput } from "./left-out-input.ts"
import { fixedMutants, leftOutMutants } from "./mutants.ts"
import type { SearchOptions } from "./suite.ts"

/** Short histories that were found once, most of them with every power cut that matters. */
export const fixedSearch: SearchOptions<FixedInput> = {
  name: "disk-fixed",
  program: "fixed-program.ts",
  usesStore: true,
  input: fc.record({ search: fc.constantFrom(...Object.values(FixedSearch)) }),
  checks: Object.values(FixedCheck),
  mutants: fixedMutants,
}

const CUTS = 60
/** More than the first mount writes until its second save. */
const WRITES_MOST = 40
/** From when a mount goes back to an older tree until its own new one is saved. */
export const leftOutSearch: SearchOptions<LeftOutInput> = {
  name: "disk-left-out",
  program: "left-out-program.ts",
  usesStore: true,
  input: fc.record({
    gap: fc.constantFrom(...Object.values(Gap)),
    writes: fc.constantFrom(...Array.from({ length: WRITES_MOST }, (_, i) => i)),
    isHalf: fc.boolean(),
    isOpened: fc.boolean(),
    cuts: fc.constant(CUTS),
  }),
  checks: Object.values(LeftOutCheck),
  witnesses: Object.values(LeftOutWitness),
  mutants: leftOutMutants,
}
