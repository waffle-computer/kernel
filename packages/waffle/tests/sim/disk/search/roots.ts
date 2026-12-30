import { R } from "../../../../store/disk/root.ts"
import { fc } from "../../engine.ts"
import { RootCheck, RootWitness } from "./checks.ts"
import { rootMutants } from "./mutants.ts"
import { RootAct, type RootGame, type RootsInput, type RootStep } from "./roots-input.ts"
import { searchSuite } from "./suite.ts"

const ROOT_BYTES = 128
const MARK = R.OWNER * 4
/** Before the first byte, before the mark, inside it, right after it, in the middle, and after the last byte. */
const ENDS = [0, 33, MARK, MARK + 2, MARK + 4, MARK + 7, MARK + 8, ROOT_BYTES / 2, ROOT_BYTES]
/** So many games take about as long as the rest of a run. */
const GAMES = 40

const step: fc.Arbitrary<RootStep> = fc.record({
  // Mostly two of them, or nothing would get old.
  tab: fc.constantFrom(0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2),
  stays: fc.boolean(),
  act: fc.constantFrom<RootAct>(
    RootAct.PROVE,
    RootAct.REST,
    RootAct.COMMIT,
    RootAct.TEAR,
    RootAct.TEAR,
    RootAct.TEAR,
  ),
  end: fc.constantFrom(...ENDS),
})
const game: fc.Arbitrary<RootGame> = fc.record({
  commits: fc.constantFrom(1, 2, 3, 4, 5),
  steps: fc.array(step, { minLength: 6, maxLength: 29, size: "max" }),
})
const input: fc.Arbitrary<RootsInput> = fc.record({
  games: fc.array(game, { minLength: GAMES, maxLength: GAMES, size: "max" }),
})

/** The two root records alone, while tabs come and go and writes end at any of a few chosen bytes. */
export const rootSuite = searchSuite({
  name: "disk-roots",
  program: "roots-program.ts",
  usesStore: false,
  input,
  checks: Object.values(RootCheck),
  witnesses: Object.values(RootWitness),
  mutants: rootMutants,
})
