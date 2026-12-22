import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCampaign, type CampaignOptions } from "../../../../tools/waffle-sim/campaign.ts"
import type { Suite } from "./simulator.ts"
import { suites } from "./suites.ts"

// Not named `.test.ts`: these need the simulator's packages, which `bun run test` does not install.

const MAIN = join(import.meta.dir, "main.ts")
/** The rarest state shows in one of seven seeds, so a change to the kernel cannot easily lose it. */
const SEEDS = Array.from({ length: 40 }, (_, seed) => BigInt(seed))
/** The defect that is hardest to find shows in one of four seeds. */
const MUTANT_SEEDS = SEEDS.slice(0, 24)
/** Seeds run once more, in other processes and behind fewer seeds. */
const REPEATED_SEEDS = SEEDS.slice(-9)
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

// The tests below come from the list itself, so they would not miss a suite that left it.
test("every suite is registered", () => {
  expect(suites.map(({ name }) => name)).toEqual([
    "diskfs",
    "diskfs-host",
    "proc-sleep",
    "proc-tree",
    "proc-pipes",
    "proc-terminals",
  ])
})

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
