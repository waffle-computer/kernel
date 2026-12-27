/** The disk suites whose programs have the kernel's core in Rust. The disk Worker's part is in TypeScript, as in a page. */
import { join } from "node:path"
import { type CaseName, caseNames, cases } from "../disk/cases.ts"
import { makesLate } from "../disk/model.ts"
import type { DiskDefect } from "../disk/mutants.ts"
import type { DiskInput } from "../disk/scenario.ts"
import { coreFile, tableFile } from "../disk/sources.ts"
import {
  buildVariants,
  diskSuite,
  type DiskSuite,
  orderSuite,
  preparedWith,
  promptSuite,
  tornSuites,
} from "../disk/suite.ts"
import type { Mutant, SuiteMutant } from "../engine.ts"
import { coreOfPage, isInRust } from "./build.ts"
import { RustCheck } from "./call-watch.ts"
import { RUST_CHANGES, RustFaults } from "./planted.ts"
import { SUFFIX } from "./suffix.ts"
import type * as volumeProgram from "./volume-program.ts"

const PROGRAM = join(import.meta.dir, "volume-program.ts")

/** The calls of programs in TypeScript. Nothing here makes one there. */
const CALLS: ReadonlySet<string> = new Set([
  tableFile("shared-store.ts"),
  coreFile("combined", "files.ts"),
])
const needsLate = ({ turns }: DiskInput): boolean =>
  turns.flatMap(({ ops, beside, hidden }) => ops.flat().concat(beside, hidden)).some(makesLate)
/** Cases with files whose contents come later wait until Rust makes such files. */
export const casesInRust: readonly CaseName[] = caseNames.filter((name) => !needsLate(cases[name]))

const isForRust = (mutant: SuiteMutant): boolean => !CALLS.has(mutant.file)
const inRust = (suite: DiskSuite): DiskSuite => ({
  ...suite,
  name: suite.name + SUFFIX,
  always: suite.always.concat(Object.values(RustCheck)),
  mutants: suite.mutants.filter(isForRust),
  prepare: (mutant) => prepare(suite, mutant),
})
async function prepare({ changes }: DiskSuite, mutant?: Mutant) {
  const isInCore = mutant !== undefined && isInRust(mutant)
  const [programs, core] = await Promise.all([
    buildVariants<typeof volumeProgram>(PROGRAM, changes, isInCore ? undefined : mutant),
    coreOfPage(isInCore ? RUST_CHANGES.concat(mutant) : RUST_CHANGES),
  ])
  const { fingerprint, run } = preparedWith(programs, ({ useRust }, world) =>
    useRust(core, (...found) => world.always(...found)),
  )
  return { fingerprint: `${fingerprint} ${core.fingerprint}`, run }
}

/** With the faults of the core too. */
export const diskInRust: DiskSuite = {
  ...inRust(diskSuite),
  mutants: diskSuite.mutants.filter(isForRust).concat(RustFaults.DISK),
}
export const promptInRust = inRust(promptSuite)
export const orderInRust = inRust(orderSuite)
export const tornInRust = tornSuites.map(inRust)
export const diskSuitesInRust: readonly DiskSuite[] = [
  diskInRust,
  promptInRust,
  orderInRust,
].concat(tornInRust)

/** The faults around the core, each with the cases that show it. */
export const defectsInRust = (
  defects: readonly DiskDefect[],
): readonly (readonly [found: CaseName, defect: DiskDefect])[] =>
  defects
    .filter(isForRust)
    .flatMap((defect) =>
      [defect.foundIn].concat(defect.alsoIn ?? []).map((found) => [found, defect] as const),
    )
    .filter(([found]) => casesInRust.includes(found))
