import { fc } from "../../engine.ts"
import { TurnCheck, TurnWitness } from "./checks.ts"
import { turnMutants } from "./mutants.ts"
import type { SearchOptions } from "./suite.ts"
import {
  Leaves,
  Mishap,
  type MishapPlan,
  PATHS,
  TabAct,
  TABS,
  type TabStep,
  type TabTurn,
  type TurnsInput,
} from "./turns-input.ts"

const VALUES = Array.from({ length: 200 }, (_, i) => i + 1)
/** So many calls go well before the disk does something, at most. One commit has about as many. */
const [AFTER_MOST, AFTER_MOST_ROOTS] = [6, 2] as const
const STEPS_MOST = 8
const below = (count: number): fc.Arbitrary<number> =>
  fc.constantFrom(...Array.from({ length: count }, (_, i) => i))

/** What happens more often than by chance. */
interface Odds {
  readonly hasLateThrows: boolean
  readonly isYoung: boolean
}

function turnsInput({ hasLateThrows, isYoung }: Odds): fc.Arbitrary<TurnsInput> {
  const what = fc.constantFrom<Mishap>(Mishap.NONE, Mishap.REFUSES, Mishap.REFUSES, Mishap.ENDS)
  const times = fc.constantFrom(1, 1, 2, 3, 5)
  const plan = (isRootOnly: boolean): fc.Arbitrary<MishapPlan> =>
    fc.record({
      what,
      after: below(isRootOnly ? AFTER_MOST_ROOTS : AFTER_MOST),
      times,
      isRootOnly: fc.constant(isRootOnly),
    })
  const step: fc.Arbitrary<TabStep> = fc.record({
    act: fc.oneof(
      { weight: 5, arbitrary: fc.constant(TabAct.WRITE) },
      { weight: 1, arbitrary: fc.constant(TabAct.SYNC) },
      { weight: 1, arbitrary: fc.constant(TabAct.MAKE_ROOM) },
      { weight: 1, arbitrary: fc.constant(TabAct.STEPS) },
    ),
    mishap: isYoung ? plan(true) : fc.oneof(plan(false), plan(true)),
    path: fc.constantFrom(...PATHS),
    value: fc.constantFrom(...VALUES),
    steps: below(STEPS_MOST),
    opensAgain: fc.boolean(),
  })
  const turn: fc.Arbitrary<TabTurn> = fc.record({
    tab: below(TABS),
    steps: fc.array(step, { maxLength: 4, size: "max" }),
    leaves: fc.constantFrom<Leaves>(
      Leaves.NOT,
      Leaves.NOT,
      Leaves.NOT,
      Leaves.SYNCED,
      Leaves.SAVES,
      Leaves.SAVES,
    ),
    isCut: fc.constantFrom(false, false, false, false, false, true),
  })
  const [least, most] = isYoung ? [2, 6] : [6, 26]
  return fc.record({
    isForgetful: fc.boolean(),
    isGrowing: fc.boolean(),
    hasLateThrows: fc.constant(hasLateThrows),
    isYoung: fc.constant(isYoung),
    turns: fc.array(turn, { minLength: least, maxLength: most, size: "max" }),
  })
}

const { WENT_ON, STOPPED, TORN_ROOT, ENDED, ONLY_LOOKED } = TurnWitness

const turnSearch = (
  name: string,
  odds: Odds,
  ...witnesses: readonly string[]
): SearchOptions<TurnsInput> => ({
  name,
  program: "turns-program.ts",
  usesStore: true,
  input: turnsInput(odds),
  checks: Object.values(TurnCheck),
  witnesses: witnesses.concat(WENT_ON, STOPPED, TORN_ROOT, ENDED),
  mutants: turnMutants,
})

/** Up to three tabs take turns with one volume, on a disk that takes a part of what it gets and ends open files. */
export const turnSearches = [
  turnSearch("disk-turns", { hasLateThrows: false, isYoung: false }, ONLY_LOOKED),
  turnSearch("disk-turns-late", { hasLateThrows: true, isYoung: false }, ONLY_LOOKED),
  turnSearch("disk-turns-young", { hasLateThrows: false, isYoung: true }),
] as const
