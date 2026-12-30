/** The disk suites with the kernel's core, for the programs and for what the disk Worker does in the tables. */
import { join } from "node:path"
import type { CaseName } from "../disk/cases.ts"
import { chosenFrom, type DiskWith, nameOfCode } from "../disk/defects.ts"
import { type DiskDefect, tornMutants } from "../disk/mutants.ts"
import type { DiskInput } from "../disk/scenario.ts"
import {
  buildVariants,
  diskSuite,
  diskSuiteWith,
  type DiskRecipe,
  type DiskSuite,
  orderSuite,
  looseSuites,
  preparedWith,
  promptSuite,
  tornSuites,
} from "../disk/suite.ts"
import { type Mutant, prepareSubject, type Suite } from "../engine.ts"
import { coreOfPage, isInRust } from "./build.ts"
import { RustCheck } from "./call-watch.ts"
import { diskFaultsInCalls, pageFaults } from "./disk-faults.ts"
import { RUST_CHANGES, RustFaults } from "./planted.ts"
import { searchesInRust } from "./search-suites.ts"
import { SUFFIX } from "./suffix.ts"
import type * as volumeProgram from "./volume-program.ts"

const PROGRAM = join(import.meta.dir, "volume-program.ts")

export const inRust = (suite: DiskRecipe): DiskSuite => ({
  ...suite,
  name: suite.name + SUFFIX,
  always: suite.always.concat(Object.values(RustCheck)),
  prepare: (mutant) => prepare(suite, mutant),
})
/** Whether a tab is ended between two steps of a call. */
const endsCalls = ({ turns }: DiskInput): boolean =>
  turns.some(({ ops, beside, hidden }) =>
    ops
      .flat()
      .concat(beside, hidden)
      .some(({ isCutOff }) => isCutOff),
  )
async function prepare({ changes }: DiskRecipe, mutant?: Mutant) {
  const isInCore = mutant !== undefined && isInRust(mutant)
  const [programs, core] = await Promise.all([
    buildVariants<typeof volumeProgram>(PROGRAM, changes, isInCore ? undefined : mutant),
    coreOfPage(isInCore ? RUST_CHANGES.concat(mutant) : RUST_CHANGES),
  ])
  const { fingerprint, run } = preparedWith(programs, ({ useRust }, world, input) =>
    useRust(core, (...found) => world.always(...found), endsCalls(input)),
  )
  return { fingerprint: `${fingerprint} ${core.fingerprint}`, run }
}

/** With the faults of the core too. */
export const diskInRust: DiskSuite = {
  ...inRust(diskSuite),
  mutants: diskSuite.mutants.concat(RustFaults.DISK, pageFaults, diskFaultsInCalls),
}
export const promptInRust = { ...inRust(promptSuite), mutants: diskInRust.mutants }
export const orderInRust = inRust(orderSuite)
export const beyondInRust = looseSuites.map(inRust)
export const tornInRust = [inRust(tornSuites[0]), inRust(tornSuites[1])] as const
const volumes: readonly Suite[] = [diskInRust, promptInRust, orderInRust]
export const diskSuitesInRust = volumes.concat(tornInRust, searchesInRust)

/** The build with faults in the core has a number for the one that counts, so there can be only one of those. */
export const diskInRustWith: DiskWith = (names) => {
  const chosen = chosenFrom(diskInRust.mutants.concat(tornMutants), names)
  const inCore = chosen.filter(isInRust)
  if (inCore.length > 1) throw new Error(`Only one of these can be in the core: ${names}`)
  const around = chosen.filter((fault) => !isInRust(fault))
  const suite = inRust(diskSuiteWith(nameOfCode(names), ...around))
  return prepareSubject({ ...suite, mutants: inCore }, inCore[0]?.name)
}

/** Each fault with the cases that show it. */
export const defectsInRust = (
  defects: readonly DiskDefect[],
): readonly (readonly [found: CaseName, defect: DiskDefect])[] =>
  defects.flatMap((defect) =>
    [defect.foundIn].concat(defect.alsoIn ?? []).map((found) => [found, defect] as const),
  )
