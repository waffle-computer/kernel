import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  runCampaign,
  type CampaignOptions,
  type CampaignReport,
} from "../../../../tools/waffle-sim/campaign.ts"
import { formatSeed, type Seed } from "../../../../tools/waffle-sim/random.ts"
import { prepareSubject, runSeed } from "../../../../tools/waffle-sim/run.ts"
import type { SuiteMutant } from "../../../../tools/waffle-sim/suite.ts"
import { Verdict } from "../../../../tools/waffle-sim/trace.ts"
import { isFull } from "./effort.ts"
import type { Suite } from "./simulator.ts"

const MAIN = join(import.meta.dir, "main.ts")
/** Seeds run once more, in another process and behind fewer seeds. */
const REPEATED = { from: 12, to: 16 }
/**
 * How many seeds to run without a defect. The first sample reaches every rare state. A change to the
 * kernel can move the rarest, which one seed in fifteen shows, and then the larger one has to.
 */
const CLEAN_ROUNDS = isFull ? [400] : [REPEATED.to, 160]
/** Each process builds the programs again, which takes longer than a few seeds. */
const CLEAN_JOBS = isFull ? 4 : 1
/**
 * How many seeds to search for a planted defect, and how many if they do not show it. Most defects
 * show at once. The hardest to find shows in one of thirty seeds, and a change to the kernel moves it.
 */
const SEARCH_ROUNDS = [16, 64, 160]
/** Only for a run that hangs. A busy machine may take far longer than usual. */
const HANG_MS = 180_000 * (isFull ? 5 : 1)

/** The short run also plants defects in this process, and two runs in one would disturb each other. */
const testCampaign = isFull ? test.concurrent : test

function seedsBetween(from: number, to: number): readonly Seed[] {
  return Array.from({ length: to - from }, (_, index) => BigInt(from + index))
}

type Sample = Pick<CampaignOptions, "seeds"> & Partial<CampaignOptions>

async function campaign(suite: Suite, sample: Sample): Promise<CampaignReport> {
  const out = await mkdtemp(join(tmpdir(), "waffle-sim-"))
  const defaults = { main: MAIN, suite, jobs: 1, out, requireCoverage: true }
  try {
    return await runCampaign({ ...defaults, ...sample })
  } finally {
    await rm(out, { recursive: true, force: true })
  }
}

/** The first sample without a problem, or the largest. Each one repeats the seeds before it. */
async function cleanCampaign(suite: Suite): Promise<CampaignReport> {
  const [first, ...larger] = CLEAN_ROUNDS.map((count) => seedsBetween(0, count))
  let report = await campaign(suite, { seeds: first!, jobs: CLEAN_JOBS })
  for (const seeds of larger) {
    if (report.problems.length === 0) return report
    report = await campaign(suite, { seeds, jobs: CLEAN_JOBS })
  }
  return report
}

/**
 * The promise that the first failing seed breaks with `mutant` planted. It tries the seeds that are
 * known to show the defect, and then searches. A process for each defect would take longer to start
 * than most of them take to show.
 */
async function firstBroken(suite: Suite, mutant: SuiteMutant): Promise<string | undefined> {
  const { name, shownBy = [] } = mutant
  const subject = await prepareSubject(suite, name)
  for (const seed of shownBy.concat(seedsBetween(0, SEARCH_ROUNDS.at(-1)!))) {
    const { verdict, violation } = await runSeed(subject, seed)
    if (verdict !== Verdict.PASSED) return violation?.property ?? verdict
  }
  return undefined
}

/** Run `suite` with `mutant` planted. The simulator's own tests shrink what they find. */
function plant(suite: Suite, { name }: SuiteMutant, seeds: readonly Seed[]) {
  return campaign(suite, { mutant: name, seeds, maxShrinkRuns: 0 })
}

async function search(suite: Suite, mutant: SuiteMutant): Promise<CampaignReport> {
  for (const [index, to] of SEARCH_ROUNDS.entries()) {
    const report = await plant(suite, mutant, seedsBetween(SEARCH_ROUNDS[index - 1] ?? 0, to))
    if (report.failures.length > 0) return report
  }
  throw new Error(`No seed shows ${mutant.name}`)
}

function testDefectShortly(suite: Suite, mutant: SuiteMutant): void {
  test(`${mutant.caughtBy} catches ${mutant.name}`, { timeout: HANG_MS }, async () => {
    expect(await firstBroken(suite, mutant)).toBe(mutant.caughtBy)
  })
}

function testDefectFully(suite: Suite, mutant: SuiteMutant): void {
  const { name, caughtBy, shownBy } = mutant
  testCampaign(`only ${caughtBy} catches ${name}`, { timeout: HANG_MS }, async () => {
    const { problems, failures } = await search(suite, mutant)
    expect(problems).toEqual([])
    expect(failures.map(({ violation }) => violation.property)).toContain(caughtBy)
  })
  if (!shownBy) return
  testCampaign(`every seed listed for ${name} still shows it`, { timeout: HANG_MS }, async () => {
    const { runs } = await plant(suite, mutant, shownBy)
    const stale = runs.filter(({ verdict }) => verdict !== Verdict.FAILED)
    expect(stale.map(({ seed }) => seed)).toEqual([])
    expect(runs.map(({ seed }) => seed)).toEqual(shownBy.map(formatSeed))
  })
}

/** The tests of one suite: it holds, it is the same in any process, and each planted defect is caught. */
export function checkSuite(suite: Suite): void {
  const promise = "holds, and gives the same bytes in any process behind any other seeds"
  testCampaign(promise, { timeout: HANG_MS }, async () => {
    const seeds = seedsBetween(REPEATED.from, REPEATED.to)
    const [all, repeated] = await Promise.all([
      cleanCampaign(suite),
      campaign(suite, { seeds, requireCoverage: false }),
    ])
    expect(all.problems).toEqual([])
    expect(repeated.runs).toEqual(all.runs.slice(REPEATED.from, REPEATED.to))
  })
  const testDefect = isFull ? testDefectFully : testDefectShortly
  for (const mutant of suite.mutants) testDefect(suite, mutant)
}
