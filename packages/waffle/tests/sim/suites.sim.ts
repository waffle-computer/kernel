import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  repeatProblems,
  runCampaign,
  type CampaignOptions,
} from "../../../../tools/waffle-sim/campaign.ts"
import { ranFrom } from "./diskfs/sweep/sweep.ts"
import { OverrideDecisions, prepareSubject, runCase, Verdict, type Suite } from "./simulator.ts"
import { suites } from "./suites.ts"

// Not named `.test.ts`: these need the simulator's packages, which `bun run test` does not install.

const MAIN = join(import.meta.dir, "main.ts")
/** The rarest state shows in one of seven seeds, so a change to the kernel cannot easily lose it. */
const SEEDS = Array.from({ length: 40 }, (_, seed) => BigInt(seed))
/** The defect that is hardest to find shows in one of four seeds. */
const MUTANT_SEEDS = SEEDS.slice(0, 24)
/** Seeds run once more, in other processes and behind fewer seeds. */
const REPEATED_SEEDS = SEEDS.slice(-9)
const SWEEP = join(import.meta.dir, "diskfs", "sweep", "main.ts")
/** `bun run sim:sweep` tries all of them. */
const WRONG_ANSWERS = 60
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
  expect(suites.map(({ name }) => name)).toEqual(["diskfs", "diskfs-host"])
})

test("the sweep sees that a run was stopped at the limit of events", async () => {
  const subject = await prepareSubject(suites[0]!)
  const input = { maxBlocks: 0, lives: [], empties: false }
  const report = await runCase(subject, { seed: 1n, input, decisions: new OverrideDecisions([]) })
  expect(ranFrom(report).isComplete).toBe(true)
  expect(ranFrom({ ...report, verdict: Verdict.INCOMPLETE }).isComplete).toBe(false)
})

test.concurrent("the checks find a sample of wrong answers", { timeout: HANG_MS }, async () => {
  const sweep = Bun.spawn(
    [process.execPath, SWEEP, "--sample", String(WRONG_ANSWERS), "--jobs", "2"],
    { stdout: "pipe", stderr: "inherit" },
  )
  const report = await new Response(sweep.stdout).text()
  expect(report).not.toMatch(/MISSED|INCOMPLETE/)
  expect(await sweep.exited).toBe(0)
})

for (const suite of suites) {
  const promise = "holds, and gives the same bytes in any process behind any other seeds"
  test.concurrent(`${suite.name}: ${promise}`, { timeout: HANG_MS }, async () => {
    const [all, repeated] = await Promise.all([
      campaign(suite, { jobs: 2 }),
      campaign(suite, { jobs: 3, seeds: REPEATED_SEEDS, requireCoverage: false }),
    ])
    expect(repeatProblems(all, repeated)).toEqual([])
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
