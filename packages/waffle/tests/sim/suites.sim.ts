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
import type { SuiteMutant } from "../../../../tools/waffle-sim/suite.ts"
import { Verdict } from "../../../../tools/waffle-sim/trace.ts"
import { isFull } from "./effort.ts"
import type { Suite } from "./simulator.ts"
import { suites } from "./suites.ts"

// Not named `.test.ts`: these need the simulator's packages, which `bun run test` does not install.

const MAIN = join(import.meta.dir, "main.ts")
/** Seeds run once more, in another process and behind fewer seeds. */
const REPEATED = { from: 12, to: 16 }
/**
 * How many seeds to run without a defect. The first sample reaches every rare state. A change to the
 * kernel can move the rarest, which one seed in fifteen shows, and then the larger one has to.
 */
const CLEAN_ROUNDS = isFull ? [400] : [REPEATED.to, 160]
const CLEAN_JOBS = isFull ? 4 : 2
/**
 * How many seeds to search for a planted defect, and how many if they do not show it. Most defects
 * show at once. The hardest to find shows in one of thirty seeds, and a change to the kernel moves it.
 */
const SEARCH_ROUNDS = [16, 64, 160]
/** What a short run tries before it searches, for a defect that nearly every seed shows. */
const FIRST_SEEDS = seedsBetween(0, 3)
/** Only for a run that hangs. A busy machine may take far longer than usual. */
const HANG_MS = 180_000 * (isFull ? 5 : 1)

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

/** Which seeds to try for `mutant`, round by round, until one shows it. */
function roundsFor({ shownBy = FIRST_SEEDS }: SuiteMutant): readonly (readonly Seed[])[] {
  const search = SEARCH_ROUNDS.map((to, index) => seedsBetween(SEARCH_ROUNDS[index - 1] ?? 0, to))
  return isFull ? search : [shownBy].concat(search)
}

/** Run `suite` with `mutant` planted. The simulator's own tests shrink what they find. */
function plant(suite: Suite, { name }: SuiteMutant, seeds: readonly Seed[]) {
  return campaign(suite, { mutant: name, seeds, maxShrinkRuns: 0 })
}

async function hunt(suite: Suite, mutant: SuiteMutant): Promise<CampaignReport> {
  for (const seeds of roundsFor(mutant)) {
    const report = await plant(suite, mutant, seeds)
    if (report.failures.length > 0) return report
  }
  throw new Error(`No seed shows ${mutant.name}`)
}

// The tests below come from the list itself, so they would not miss a suite that left it.
test("every suite is registered", () => {
  expect(suites.map(({ name }) => name)).toEqual([
    "diskfs",
    "diskfs-host",
    "opfs-workspaces",
    "opfs-runtime",
    "tabs",
    "mirrors",
    "tabs-storage",
  ])
})

for (const suite of suites) {
  const promise = "holds, and gives the same bytes in any process behind any other seeds"
  test.concurrent(`${suite.name}: ${promise}`, { timeout: HANG_MS }, async () => {
    const seeds = seedsBetween(REPEATED.from, REPEATED.to)
    const [all, repeated] = await Promise.all([
      cleanCampaign(suite),
      campaign(suite, { seeds, requireCoverage: false }),
    ])
    expect(all.problems).toEqual([])
    expect(repeated.runs).toEqual(all.runs.slice(REPEATED.from, REPEATED.to))
  })

  for (const mutant of suite.mutants) {
    test.concurrent(
      `${suite.name}: ${mutant.caughtBy} catches ${mutant.name}`,
      { timeout: HANG_MS },
      async () => {
        const { problems, failures } = await hunt(suite, mutant)
        expect(problems).toEqual([])
        expect(failures.map(({ violation }) => violation.property)).toContain(mutant.caughtBy)
      },
    )
  }

  for (const mutant of suite.mutants.filter(({ shownBy }) => isFull && shownBy)) {
    test.concurrent(
      `${suite.name}: every seed listed for ${mutant.name} still shows it`,
      { timeout: HANG_MS },
      async () => {
        const { runs } = await plant(suite, mutant, mutant.shownBy!)
        const stale = runs.filter(({ verdict }) => verdict !== Verdict.FAILED)
        expect(stale.map(({ seed }) => seed)).toEqual([])
        expect(runs.map(({ seed }) => seed)).toEqual(mutant.shownBy!.map(formatSeed))
      },
    )
  }
}
