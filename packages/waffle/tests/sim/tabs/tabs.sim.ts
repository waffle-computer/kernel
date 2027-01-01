import { expect, test } from "bun:test"
import { prepareSubject, runCase, Verdict } from "../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../seed-tests.ts"
import type { TabsInput } from "./acts.ts"
import {
  excusedCases,
  type Fact,
  FAULT_CAUSE,
  faultCases,
  faultsAfterAClear,
  faultsBesideAnException,
  repairedCases,
} from "./cases.ts"
import { tabsSuite } from "./suite.ts"
import { playsOf, written } from "./written.ts"

/** About one seed in three hundred has a runtime from before a clear beside one from after it. Three of these do, all in Chromium. */
const SEEDS = 900
const code = await prepareSubject(tabsSuite)

/** No run of the history breaks a rule. Answers the traces. */
async function goesWell(name: string, input: TabsInput): Promise<readonly Lines[]> {
  const traces: Lines[] = []
  for (const play of playsOf(name, input)) {
    const { violation, verdict, lines } = await runCase(code, { seed: 0n, ...play })
    expect(violation).toBeUndefined()
    expect(verdict).toBe(Verdict.PASSED)
    traces.push(lines)
  }
  return traces
}
type Lines = readonly string[]
const isShownBy = (fact: Fact, note: unknown): boolean =>
  typeof note === "object" && note !== null && Bun.deepMatch(fact, note)
/** How many of these facts a run has come to, one after the other. */
function reachedBy(lines: Lines, facts: readonly Fact[]): number {
  const notesOf = (line: string): readonly unknown[] => JSON.parse(line).notes ?? []
  let at = 0
  for (const note of lines.flatMap(notesOf))
    if (at < facts.length && isShownBy(facts[at]!, note)) at++
  return at
}

test("all written times belong to a history", () => {
  const histories = Object.assign(
    {},
    repairedCases,
    excusedCases,
    faultCases,
    faultsAfterAClear,
    faultsBesideAnException,
  )
  expect(Object.keys(histories)).toEqual(expect.arrayContaining(Object.keys(written)))
})
test.each(Object.entries(repairedCases))(
  "%s goes well",
  async (name, input) => void (await goesWell(name, input)),
  HANG_MS,
)
test.each(Object.entries(excusedCases))(
  "%s goes well, and some run needs the exception for just that",
  async (name, { input, excuse, who, after }) => {
    const facts = (after as readonly Fact[]).concat({ excused: who, excuse })
    const reached = (await goesWell(name, input)).map((lines) => reachedBy(lines, facts))
    expect(Math.max(...reached)).toBe(facts.length)
  },
  HANG_MS,
)

/** The rules that some run of this history breaks, and what each check said. */
async function brokenBy(name: string, input: TabsInput, fault?: string): Promise<string[]> {
  const subject = fault ? await prepareSubject(tabsSuite, fault) : code
  const broken = new Set<string>()
  for (const play of playsOf(name, input)) {
    const { violation } = await runCase(subject, { seed: 0n, ...play })
    if (violation) broken.add(violation.property).add(violation.cause)
  }
  return Array.from(broken)
}
async function findsFault(name: string, input: TabsInput): Promise<void> {
  const { caughtBy } = tabsSuite.mutants.find((fault) => fault.name === name)!
  expect(await brokenBy(name, input)).toEqual([])
  const broken = await brokenBy(name, input, name)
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
