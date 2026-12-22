import { afterAll, expect, test } from "bun:test"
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
const out = await mkdtemp(join(tmpdir(), "waffle-sim-"))
afterAll(() => rm(out, { recursive: true, force: true }))

function campaign(suite: Suite, options: Partial<CampaignOptions> = {}) {
  const defaults = { main: MAIN, suite, seeds: SEEDS, jobs: 1, out, requireCoverage: true }
  return runCampaign({ ...defaults, ...options })
}

for (const suite of suites) {
  test(`${suite.name}: holds, and gives the same bytes in three processes and three shares`, async () => {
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
    test(`${suite.name}: ${mutant.caughtBy} catches ${mutant.name}`, async () => {
      const { problems, failures } = await campaign(suite, { mutant: mutant.name })
      expect(problems).toEqual([])
      expect(failures.map(({ violation }) => violation.property)).toContain(mutant.caughtBy)
    })
  }
}
