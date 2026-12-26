import { expect, test } from "bun:test"
import { prepareSubject, runCase, SeededDecisions, Verdict } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import type { TabsInput } from "./acts.ts"
import {
  excusedCases,
  FAULT_CAUSE,
  FIRST_DRAW,
  faultCases,
  faultsAfterAClear,
  faultsBesideAnException,
  repairedCases,
} from "./cases.ts"
import { tabsSuite } from "./suite.ts"

/** About one seed in a hundred has a tab that waits for a leader that the browser has stopped. */
const SEEDS = 600
/** What the history leaves open, such as how long each save takes, is drawn so many times. */
const DRAWS = 40

const code = await prepareSubject(tabsSuite)

/** None of the draws breaks a rule. Answers which rare states and exceptions some of them came to. */
async function goesWell(input: TabsInput, first = 0): Promise<ReadonlySet<string>> {
  const met = new Set<string>()
  for (let draw = first; draw < first + DRAWS; draw++) {
    const decisions = new SeededDecisions(BigInt(draw))
    const report = await runCase(code, { seed: 0n, input, decisions })
    expect(report.violation).toBeUndefined()
    expect(report.verdict).toBe(Verdict.PASSED)
    for (const name of Object.keys(report.coverage.sometimes)) met.add(name)
  }
  return met
}

test.each(Object.entries(repairedCases))(
  "%s goes well",
  async (name, input) => void (await goesWell(input, FIRST_DRAW[name])),
  HANG_MS,
)
test.each(Object.entries(excusedCases))(
  "%s goes well, and some draw needs the exception",
  async (name, { input, excuse }) =>
    expect(await goesWell(input, FIRST_DRAW[name])).toContain(excuse),
  HANG_MS,
)

/** The rules that some draw of this history breaks, and what each check said. */
async function brokenBy(input: TabsInput, first = 0, fault?: string): Promise<string[]> {
  const subject = fault ? await prepareSubject(tabsSuite, fault) : code
  const broken = new Set<string>()
  for (let draw = first; draw < first + DRAWS; draw++) {
    const decisions = new SeededDecisions(BigInt(draw))
    const { violation } = await runCase(subject, { seed: 0n, input, decisions })
    if (violation) broken.add(violation.property).add(violation.cause)
  }
  return Array.from(broken)
}
async function findsFault(name: string, input: TabsInput): Promise<void> {
  const { caughtBy } = tabsSuite.mutants.find((fault) => fault.name === name)!
  const first = FIRST_DRAW[name]
  expect(await brokenBy(input, first)).toEqual([])
  const broken = await brokenBy(input, first, name)
  expect(broken).toContain(caughtBy)
  expect(broken).toContain(FAULT_CAUSE[name] ?? caughtBy)
}
test.each(Object.entries(faultCases))("its history finds %s", findsFault, HANG_MS)
test.each(Object.entries(faultsAfterAClear))(
  "a history with a clear before it finds %s",
  findsFault,
  HANG_MS,
)
test.each(Object.entries(faultsBesideAnException))(
  "a history with an exception finds %s",
  findsFault,
  HANG_MS,
)

testSeeds(tabsSuite, SEEDS)
testFaults(
  tabsSuite,
  tabsSuite.mutants.map(({ name }) => name).filter((name) => !(name in faultCases)),
)
