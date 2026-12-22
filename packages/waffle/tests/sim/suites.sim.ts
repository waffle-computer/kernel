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
/** The simulator's own tests shrink to the end. Here the name of the broken promise is enough. */
const MAX_SHRINK_RUNS = 50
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
  const promise = "holds, and gives the same bytes in three processes and three shares"
  test.concurrent(`${suite.name}: ${promise}`, { timeout: HANG_MS }, async () => {
    const [once, again, shared] = await Promise.all([
      campaign(suite),
      campaign(suite),
      campaign(suite, { jobs: 3 }),
    ])
    expect(once.problems).toEqual([])
    expect(again.runs).toEqual(once.runs)
    expect(shared.runs).toEqual(once.runs)
    expect([again.hash, shared.hash]).toEqual([once.hash, once.hash])
    // The same seed after other neighbours, and after none.
    const last = SEEDS.at(-1)!
    const [alone, after] = await Promise.all([
      campaign(suite, { seeds: [last], requireCoverage: false }),
      campaign(suite, { seeds: [2n, 5n, last], requireCoverage: false }),
    ])
    expect(alone.runs[0]).toEqual(once.runs.at(-1)!)
    expect(after.runs.at(-1)).toEqual(once.runs.at(-1)!)
  })

  for (const mutant of suite.mutants) {
    test.concurrent(
      `${suite.name}: ${mutant.caughtBy} catches ${mutant.name}`,
      { timeout: HANG_MS },
      async () => {
        const { problems, failures } = await campaign(suite, {
          mutant: mutant.name,
          seeds: MUTANT_SEEDS,
          maxShrinkRuns: MAX_SHRINK_RUNS,
        })
        expect(problems).toEqual([])
        expect(failures.map(({ violation }) => violation.property)).toContain(mutant.caughtBy)
      },
    )
  }
}
