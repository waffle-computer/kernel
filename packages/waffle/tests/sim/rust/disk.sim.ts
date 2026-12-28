import { expect, test } from "bun:test"
import { caseNames, cases } from "../disk/cases.ts"
import { answersIn, answersOnFullDisk, heard, heardIn } from "../disk/heard.ts"
import { mutants } from "../disk/mutants.ts"
import { runInput, turnsOf } from "../disk/trace.ts"
import { prepareSubject, Verdict } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import { diskFaults, diskFaultsInCalls, LOCKED_STAT, pageFaults } from "./disk-faults.ts"
import { defectsInRust, diskInRust, isForRust } from "./disk-suites.ts"

const SEEDS = 100

const code = await prepareSubject(diskInRust)

test.each(caseNames)(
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

test(
  "a program that waits for room hears that the disk is full",
  async () => {
    const report = await runInput(code, cases["contents-wait-for-room-on-a-full-disk"])
    expect(answersIn(report)).toEqual(answersOnFullDisk.RUST)
  },
  HANG_MS,
)

test("every fault in the core in TypeScript has one of its name with the core in Rust", () => {
  const inTypescript = mutants.filter((fault) => !isForRust(fault)).map(({ name }) => name)
  const inRust = new Set(diskFaults.concat(pageFaults).map(({ name }) => name))
  expect(inTypescript.length).toBeGreaterThan(0)
  expect(inTypescript.filter((name) => !inRust.has(name))).toEqual([])
})

testSeeds(diskInRust, SEEDS)
/** The first seeds show these. */
testFaults(diskInRust, [
  "new-mode-is-not-for-the-disk",
  "sync-does-not-wait-for-a-commit-under-way",
])

const planted = defectsInRust(mutants.concat(diskFaults, pageFaults, diskFaultsInCalls)).map(
  ([found, { name, caughtBy }]) => [found, name, caughtBy] as const,
)
test.each(planted)(
  "%s finds %s with the core in Rust",
  async (found, name, caughtBy) => {
    const broken = await prepareSubject(diskInRust, name)
    const { violation } = await runInput(broken, cases[found])
    expect(violation?.property).toBe(caughtBy)
    if (name === LOCKED_STAT)
      expect(violation?.detail).toBe(
        "stat: Error: the core in Rust left a lock outside awaitLock to TypeScript",
      )
  },
  HANG_MS,
)
