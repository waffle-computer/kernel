import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCampaign, type CampaignOptions } from "../../../../tools/waffle-sim/campaign.ts"
import type { Suite } from "./simulator.ts"
import { suites } from "./suites.ts"

// Not named `.test.ts`: these need the simulator's packages, which `bun run test` does not install.

const MAIN = join(import.meta.dir, "main.ts")
/** Enough for every suite to reach its rare states. */
const SEEDS = Array.from({ length: 24 }, (_, seed) => BigInt(seed))
/** A defect that has to be found shows in the first few seeds. */
const MUTANT_SEEDS = SEEDS.slice(0, 8)
/** Only for a run that hangs. A busy machine may take far longer than usual. */
const HANG_MS = 180_000

async function campaign(suite: Suite, options: Partial<CampaignOptions> = {}) {
  const out = await mkdtemp(join(tmpdir(), "waffle-sim-"))
  const defaults = { main: MAIN, suite, seeds: SEEDS, jobs: 1, out, requireCoverage: true }
  try {
    return await runCampaign({ ...defaults, ...options })
  } finally {
    await rm(out, { recursive: true, force: true })
  }
}

for (const suite of suites) {
  const promise = "holds, and gives the same bytes in any process behind any other seeds"
  test.concurrent(`${suite.name}: ${promise}`, { timeout: HANG_MS }, async () => {
    const last = SEEDS.at(-1)!
    const [together, shared, alone] = await Promise.all([
      campaign(suite),
      campaign(suite, { jobs: 3 }),
      campaign(suite, { seeds: [last], requireCoverage: false }),
    ])
    expect(together.problems).toEqual([])
    expect(shared.runs).toEqual(together.runs)
    expect(shared.hash).toBe(together.hash)
    expect(alone.runs).toEqual(together.runs.slice(-1))
  })

  for (const mutant of suite.mutants) {
    test.concurrent(
      `${suite.name}: ${mutant.caughtBy} catches ${mutant.name}`,
      { timeout: HANG_MS },
      async () => {
        const { problems, failures } = await campaign(suite, {
          mutant: mutant.name,
          seeds: MUTANT_SEEDS,
          // The simulator's own tests shrink. Here the name of the broken promise is enough.
          maxShrinkRuns: 0,
        })
        expect(problems).toEqual([])
        expect(failures.map(({ violation }) => violation.property)).toContain(mutant.caughtBy)
      },
    )
  }
}
