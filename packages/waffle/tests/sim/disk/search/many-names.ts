import { fc } from "../../engine.ts"
import { NamesCheck, NamesWitness } from "./checks.ts"
import {
  type Beside,
  FOLDERS,
  LARGE as LARGE_FOLDER,
  type ManyNamesInput,
  MOUNT_POINT,
  NAMES,
  NamesAct,
  type NamesStep,
  type PlainStep,
  PROGRAMS,
} from "./many-names-input.ts"
import type { SearchOptions } from "./suite.ts"

const [STEPS_LEAST, STEPS_MOST] = [10, 50] as const
const VALUES = Array.from({ length: 200 }, (_, i) => i + 1)
/**
 * How many names two folders have from the start. The tables have 63 rows, and every name of a folder needs one. The ways there take
 * five, so 58 are the most that fit.
 */
const FILLED = [0, 5, 20, 35] as const
const LARGE = [0, 10, 25, 40, 50, 55, 58, 60, 90] as const
/** What the disk Worker does for one step is seldom longer than so many pauses. */
const PAUSES_MOST = 60

const weighted = (weights: readonly (readonly [number, NamesAct])[]): fc.Arbitrary<NamesAct> =>
  fc.oneof(...weights.map(([weight, act]) => ({ weight, arbitrary: fc.constant(act) })))
const BY_PROGRAMS = [
  [6, NamesAct.LOOK],
  [6, NamesAct.WRITE],
  [4, NamesAct.REMOVE],
  [4, NamesAct.RENAME],
  [2, NamesAct.LINK],
  [2, NamesAct.MAKE_FOLDER],
  [2, NamesAct.REMOVE_FOLDER],
  [2, NamesAct.KEEP],
  [1, NamesAct.READ_KEPT],
  [1, NamesAct.WATCH],
  [1, NamesAct.UNWATCH],
  [9, NamesAct.LIST],
  [1, NamesAct.MOUNT],
  [1, NamesAct.UNMOUNT],
  [3, NamesAct.END],
] as const
const BY_THE_DISK = [
  [5, NamesAct.SYNC],
  [4, NamesAct.BE_LATE],
  [3, NamesAct.ANSWER],
  [2, NamesAct.PUT_DOWN],
  [1, NamesAct.STEPS],
  [3, NamesAct.FILL_UP],
  [2, NamesAct.HAVE_ROOM],
  [1, NamesAct.CUT_POWER],
] as const

const isOfMount = (act: NamesAct): boolean => act === NamesAct.MOUNT || act === NamesAct.UNMOUNT
/** Most is done in one folder, so that its names come, leave and change while somebody has it open. */
const folder = fc.oneof(
  { weight: 2, arbitrary: fc.constant(LARGE_FOLDER) },
  { weight: 3, arbitrary: fc.constantFrom(...FOLDERS) },
)
const stepOf = (act: fc.Arbitrary<NamesAct>): fc.Arbitrary<PlainStep> =>
  fc
    .record({
      act,
      program: fc.nat({ max: PROGRAMS - 1 }),
      folder,
      name: fc.constantFrom(...NAMES),
      toFolder: folder,
      toName: fc.constantFrom(...NAMES),
      value: fc.constantFrom(...VALUES),
    })
    .map((step) => (isOfMount(step.act) ? { ...step, folder: MOUNT_POINT } : step))

const beside: fc.Arbitrary<Beside> = fc.record({
  after: fc.nat({ max: PAUSES_MOST }),
  step: stepOf(
    fc.oneof(
      { weight: 30, arbitrary: weighted(BY_PROGRAMS) },
      { weight: 1, arbitrary: fc.constant(NamesAct.CUT_POWER) },
    ),
  ),
})
const step: fc.Arbitrary<NamesStep> = fc
  .tuple(
    stepOf(weighted([...BY_PROGRAMS, ...BY_THE_DISK])),
    fc.array(beside, { maxLength: 6, size: "max" }),
  )
  .map(([plain, others]) => ({ ...plain, beside: others }))

/** Two programs and a disk Worker in folders whose names don't fit into memory together. */
export const namesSearch: SearchOptions<ManyNamesInput> = {
  name: "disk-many-names",
  program: "many-names-program.ts",
  usesStore: true,
  input: fc.record({
    filled: fc.constantFrom(...FILLED),
    large: fc.constantFrom(...LARGE),
    steps: fc.array(step, { minLength: STEPS_LEAST, maxLength: STEPS_MOST, size: "max" }),
  }),
  checks: Object.values(NamesCheck),
  witnesses: Object.values(NamesWitness),
}
