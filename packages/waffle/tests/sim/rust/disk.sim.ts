import { expect, test } from "bun:test"
import { Files, OpenFlag, SharedStore, SOURCE_WORDS } from "../../kernel/core.ts"
import { caseNames, cases } from "../disk/cases.ts"
import { heard, heardIn } from "../disk/heard.ts"
import { mutants } from "../disk/mutants.ts"
import { runDefect, runInput, turnsOf } from "../disk/trace.ts"
import { prepareSubject, Verdict } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import { coreOfPage } from "./build.ts"
import { diskFaults } from "./disk-faults.ts"
import { casesInRust, defectsInRust, diskInRust } from "./disk-suites.ts"
import { RUST_CHANGES } from "./planted.ts"
import { coreInRust } from "./volume-calls.ts"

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
    const known = heard[name]
    if (known) expect(heardIn(report)).toEqual(known)
  },
  HANG_MS,
)

/** TypeScript puts a file into the tables whose contents come later. */
async function opensLate(): Promise<boolean> {
  const PAGES = 256
  const OTHER = 2
  const noCheck = (): void => {}
  const nobody = { save: () => undefined, serve: () => false }
  const { memory, at, callsWith } = coreInRust(await coreOfPage(RUST_CHANGES), noCheck)(PAGES)
  SharedStore.format(memory, at, false)
  const made = new Files(memory, at, OTHER).pend("/a", new Int32Array(SOURCE_WORDS).fill(1), 1)
  expect(made).toBe(0)
  const calls = callsWith(nobody)
  expect(calls.names(calls.open("/", OpenFlag.READ | OpenFlag.DIRECTORY, 0))).toContain("a")
  try {
    return calls.open("/a", OpenFlag.READ, 0) > 0
  } catch {
    return false
  }
}
test("no case is left out for files whose contents come later once Rust opens one", async () => {
  expect(casesInRust.length === caseNames.length).toBe(await opensLate())
})

testSeeds(diskInRust, SEEDS)
/** The first seeds show these. */
testFaults(diskInRust, [
  "new-mode-is-not-for-the-disk",
  "sync-does-not-wait-for-a-commit-under-way",
])

const planted = defectsInRust(mutants.concat(diskFaults)).map(
  ([found, defect]) => [found, defect.name, defect] as const,
)
test.each(planted)(
  "%s finds %s with the core in Rust",
  async (found, name, defect) => {
    const broken = await prepareSubject(diskInRust, name)
    const { violation } = await runDefect(broken, cases[found], defect)
    expect(violation?.property).toBe(defect.caughtBy)
  },
  HANG_MS,
)
