import { expect, test } from "bun:test"
import { cases } from "../disk/cases.ts"
import { mutants } from "../disk/mutants.ts"
import { runInput, turnsOf } from "../disk/trace.ts"
import { prepareSubject, Verdict } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import { casesInRust, defectsInRust, diskInRust } from "./disk-suites.ts"
import { RustFaults } from "./planted.ts"

const SEEDS = 100

const code = await prepareSubject(diskInRust)

test.each(casesInRust)(
  "%s loses nothing with the core in Rust",
  async (name) => {
    const report = await runInput(code, cases[name])
    expect(report.violation).toBeUndefined()
    expect(report.verdict).toBe(Verdict.PASSED)
    // A stop or a fault that no longer comes would leave a case that tries nothing.
    expect(turnsOf(report).filter(({ missed }) => missed > 0)).toEqual([])
  },
  HANG_MS,
)

testSeeds(diskInRust, SEEDS)
testFaults(
  diskInRust,
  RustFaults.DISK.map(({ name }) => name),
)

const plantedIn = defectsInRust(mutants).map(
  ([found, { name, caughtBy }]) => [found, name, caughtBy] as const,
)
test.each(plantedIn)(
  "%s finds %s with the core in Rust",
  async (found, name, caughtBy) => {
    const broken = await prepareSubject(diskInRust, name)
    const { violation } = await runInput(broken, cases[found])
    expect(violation?.property).toBe(caughtBy)
  },
  HANG_MS,
)
