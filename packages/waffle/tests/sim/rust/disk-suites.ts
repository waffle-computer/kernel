/** The disk suites with the kernel's core in Rust, for the programs and for what the disk Worker does in the tables. */
import { join } from "node:path"
import type { CaseName } from "../disk/cases.ts"
import { chosenFrom, type DiskWith, nameOfCode } from "../disk/defects.ts"
import { type DiskDefect, tornMutants } from "../disk/mutants.ts"
import type { DiskInput } from "../disk/scenario.ts"
import { coreFile, kernelFile, tableFile } from "../disk/sources.ts"
import {
  buildVariants,
  diskSuite,
  diskSuiteWith,
  type DiskSuite,
  orderSuite,
  looseSuites,
  preparedWith,
  promptSuite,
  tornSuites,
} from "../disk/suite.ts"
import { type Mutant, prepareSubject, type SuiteMutant, type Suite } from "../engine.ts"
import { coreOfPage, isInRust } from "./build.ts"
import { RustCheck } from "./call-watch.ts"
import { diskFaultsInCalls, pageFaults } from "./disk-faults.ts"
import { RUST_CHANGES, RustFaults } from "./planted.ts"
import { searchesInRust } from "./search-suites.ts"
import { SUFFIX } from "./suffix.ts"
import type * as volumeProgram from "./volume-program.ts"

const PROGRAM = join(import.meta.dir, "volume-program.ts")

/** The core in TypeScript. Nothing here makes a call there. */
const CORE: ReadonlySet<string> = new Set([
  tableFile("changes.ts"),
  tableFile("names.ts"),
  tableFile("page-cache.ts"),
  tableFile("records.ts"),
  tableFile("shared-store.ts"),
  coreFile("combined", "files.ts"),
])
const FORGETS_NAMES: Mutant = {
  name: "forgets-names-in-rust",
  file: kernelFile("core", "disk", "names.ts"),
  find: "inodes: Math.floor(inodes / FEW), entries: Math.floor(dentries / FEW) })",
  replace: "inodes, entries: dentries })",
}
export const isForRust = (mutant: SuiteMutant): boolean => !CORE.has(mutant.file)
export const inRust = (suite: DiskSuite): DiskSuite => ({
  ...suite,
  name: suite.name + SUFFIX,
  always: suite.always.concat(Object.values(RustCheck)),
  mutants: suite.mutants.filter(isForRust),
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
async function prepare({ changes }: DiskSuite, mutant?: Mutant) {
  const isInCore = mutant !== undefined && isInRust(mutant)
  const [programs, core] = await Promise.all([
    buildVariants<typeof volumeProgram>(
      PROGRAM,
      changes,
      isInCore ? undefined : mutant,
      FORGETS_NAMES,
    ),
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
  mutants: diskSuite.mutants
    .filter(isForRust)
    .concat(RustFaults.DISK, pageFaults, diskFaultsInCalls),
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

/** The faults around the core, each with the cases that show it. */
export const defectsInRust = (
  defects: readonly DiskDefect[],
): readonly (readonly [found: CaseName, defect: DiskDefect])[] =>
  defects
    .filter(isForRust)
    .flatMap((defect) =>
      [defect.foundIn].concat(defect.alsoIn ?? []).map((found) => [found, defect] as const),
    )
