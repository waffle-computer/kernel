import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  runCampaign,
  type CampaignOptions,
  type CampaignReport,
} from "../../../../tools/waffle-sim/campaign.ts"
import type { Seed } from "../../../../tools/waffle-sim/random.ts"
import type { Suite } from "./simulator.ts"
import { suites } from "./suites.ts"

// Not named `.test.ts`: these need the simulator's packages, which `bun run test` does not install.

const MAIN = join(import.meta.dir, "main.ts")
/** The rarest state shows in one of seven seeds, so a change to the kernel cannot easily lose it. */
const SEEDS = seedsUpTo(40)
/**
 * How many seeds to search for a planted defect, and how many if they do not show it. Most defects
 * show at once. The hardest to find shows in one of twenty seeds, and a change to the kernel moves it.
 */
const MUTANT_ROUNDS = [16, 64, 160]
/** Seeds run once more, in other processes and behind fewer seeds. */
const REPEATED_SEEDS = SEEDS.slice(-9)
/** Only for a run that hangs. A busy machine may take far longer than usual. */
const HANG_MS = 180_000

function seedsUpTo(count: number): readonly Seed[] {
  return Array.from({ length: count }, (_, seed) => BigInt(seed))
}

async function campaign(suite: Suite, options: Partial<CampaignOptions> = {}) {
  const out = await mkdtemp(join(tmpdir(), "waffle-sim-"))
  const defaults = { main: MAIN, suite, seeds: SEEDS, jobs: 1, out, requireCoverage: true }
  try {
    return await runCampaign({ ...defaults, ...options })
  } finally {
    await rm(out, { recursive: true, force: true })
  }
}

/** Run `suite` with `mutant` planted until a seed fails, or every round is over. */
async function hunt(suite: Suite, mutant: string): Promise<CampaignReport> {
  let from = 0
  for (const to of MUTANT_ROUNDS) {
    const seeds = seedsUpTo(to).slice(from)
    // The simulator's own tests shrink. Here the name of the broken promise is enough.
    const report = await campaign(suite, { mutant, seeds, maxShrinkRuns: 0 })
    if (report.failures.length > 0) return report
    from = to
  }
  throw new Error(`${from} seeds do not show ${mutant}`)
}

for (const suite of suites) {
  const promise = "holds, and gives the same bytes in any process behind any other seeds"
  test.concurrent(`${suite.name}: ${promise}`, { timeout: HANG_MS }, async () => {
    const [all, repeated] = await Promise.all([
      campaign(suite, { jobs: 2 }),
      campaign(suite, { jobs: 3, seeds: REPEATED_SEEDS, requireCoverage: false }),
    ])
    expect(all.problems).toEqual([])
    expect(repeated.runs).toEqual(all.runs.slice(-REPEATED_SEEDS.length))
  })

  for (const mutant of suite.mutants) {
    test.concurrent(
      `${suite.name}: ${mutant.caughtBy} catches ${mutant.name}`,
      { timeout: HANG_MS },
      async () => {
        const { problems, failures } = await hunt(suite, mutant.name)
        expect(problems).toEqual([])
        expect(failures.map(({ violation }) => violation.property)).toContain(mutant.caughtBy)
      },
    )
  }
}
