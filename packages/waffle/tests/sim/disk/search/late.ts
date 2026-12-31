import { fc } from "../../engine.ts"
import { LateCheck, LateWitness } from "./checks.ts"
import { CHANGING } from "./late-files.ts"
import { ActKind, type FileChange, type LateAct, type LateInput } from "./late-input.ts"
import { lateMutants } from "./mutants.ts"
import type { SearchOptions } from "./suite.ts"

/** The log's length at which a new tree is due: always, sometimes, never. */
const [ALWAYS, SOMETIMES, NEVER] = [1, 1 << 14, 1 << 30] as const
const ACTS_LEAST = 14
const ACTS_MOST = 45

const kind = fc.oneof(
  { weight: 12, arbitrary: fc.constant(ActKind.CHANGE) },
  { weight: 6, arbitrary: fc.constant(ActKind.OPEN) },
  { weight: 2, arbitrary: fc.constant(ActKind.KEEP) },
  { weight: 2, arbitrary: fc.constant(ActKind.SAVE) },
  { weight: 1, arbitrary: fc.constant(ActKind.STEPS) },
  { weight: 1, arbitrary: fc.constant(ActKind.MAKE_ROOM) },
)
const change: fc.Arbitrary<FileChange> = fc.record({
  path: fc.constantFrom(...CHANGING),
  isDeleted: fc.constantFrom(false, false, false, false, false, true),
})

/** What happens to the volume besides its power cuts, which are tried on copies. */
interface Dangers {
  /** One act in so many is followed by a real power cut, after which everything goes on. 0 for none. */
  readonly cutOneIn: number
  /** The Worker ends in the middle of some saves. */
  readonly hasEnds: boolean
  /** Sizes of volumes that are nearly full, or 0. */
  readonly limits: readonly number[]
}

const oneIn = (count: number): fc.Arbitrary<boolean> =>
  count === 0
    ? fc.constant(false)
    : fc.constantFrom(...Array.from({ length: count }, (_, i) => i === count - 1))
const never = fc.constant(null)
/**
 * Most saves take one flush. The first one of a tab takes six, or nine when the volume has had only a few saves, and only the last of
 * these is its commit. The tab that makes the volume needs two.
 */
const ends = fc.oneof(
  { weight: 3, arbitrary: never },
  { weight: 1, arbitrary: fc.constantFrom(0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 5, 8) },
)
const endsEarly = fc.oneof(
  { weight: 1, arbitrary: never },
  { weight: 2, arbitrary: fc.constantFrom(0, 0, 1, 2, 3, 4, 5, 5, 5, 6, 8) },
)

function lateInput({ cutOneIn, hasEnds, limits }: Dangers): fc.Arbitrary<LateInput> {
  const isFull = limits.some((limit) => limit > 0)
  const checkpointAt = isFull
    ? fc.constantFrom(ALWAYS, ALWAYS, SOMETIMES)
    : fc.constantFrom(ALWAYS, SOMETIMES, NEVER)
  const act: fc.Arbitrary<LateAct> = fc.record({
    kind,
    changes: fc.array(change, { minLength: 1, maxLength: 2 }),
    checkpointAt,
    ends: hasEnds ? ends : never,
    endsEarly: hasEnds ? endsEarly : never,
    isCut: oneIn(cutOneIn),
  })
  return fc.record({
    limitMiB: fc.constantFrom(...limits),
    checkpointAt,
    emptied: isFull ? fc.array(fc.nat({ max: 63 }), { maxLength: 3 }) : fc.constant([]),
    acts: fc.array(act, { minLength: ACTS_LEAST, maxLength: ACTS_MOST, size: "max" }),
  })
}

const NEARLY_FULL = [6, 7, 8] as const
const { TOLD, UNREADABLE, WENT_ON, KILLED, REFUSED } = LateWitness

const lateSearch = (
  name: string,
  dangers: Dangers,
  ...witnesses: readonly string[]
): SearchOptions<LateInput> => ({
  name,
  program: "late-program.ts",
  usesStore: true,
  input: lateInput(dangers),
  checks: Object.values(LateCheck),
  witnesses: witnesses.concat(TOLD, UNREADABLE),
  mutants: lateMutants,
})

/** One volume on a disk that promises nothing about the order of its last flushes. */
export const lateSearches = [
  lateSearch("disk-late", { cutOneIn: 0, hasEnds: false, limits: [0] }),
  lateSearch("disk-late-again", { cutOneIn: 25, hasEnds: false, limits: [0] }, WENT_ON),
  lateSearch("disk-late-ends", { cutOneIn: 8, hasEnds: true, limits: [0] }, WENT_ON, KILLED),
  lateSearch("disk-late-full", { cutOneIn: 0, hasEnds: false, limits: NEARLY_FULL }, REFUSED),
  lateSearch(
    "disk-late-full-ends",
    { cutOneIn: 8, hasEnds: true, limits: NEARLY_FULL },
    REFUSED,
    WENT_ON,
    KILLED,
  ),
] as const
