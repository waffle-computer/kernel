import { expect, test } from "bun:test"
import { crashAtEveryStep, isFirstSuperblock, type Scenario } from "./crash-sweep.ts"
import { Victim } from "./site.ts"
import { Loss, Task, WorkspaceSite } from "./workspace-site.ts"
import { buildPrograms } from "./workspaces-suite.ts"

// Not named `.test.ts`: it needs the simulator's packages, which `bun run test` does not install.

const CREATE = [{ task: Task.CREATE, tab: 0, pick: 0 }]
/** Only for a run that hangs. */
const HANG_MS = 180_000

const programs = await buildPrograms()

/**
 * Crash a site's first `create`, come back, and check all there is to check: the site lists no
 * stranger, makes a new workspace, fills and reads it, and keeps no files of the first one, except
 * for the volumes it answers, which a clear left behind.
 */
const createAndComeBack: Scenario<readonly string[]> = async (world, options, crash) => {
  const app = new WorkspaceSite(world, programs, options)
  await app.live({ commands: CREATE, crash })
  const step = app.site.crashedAt
  await app.finish(Loss.NOTHING)
  return { step, found: app.leftByClear }
}

for (const kept of [0, 1, 100, 4095]) {
  test(
    `a Worker dies at any step of a create, with ${kept} bytes of its write kept`,
    { timeout: HANG_MS },
    async () => {
      const crashes = await crashAtEveryStep(createAndComeBack, Victim.CLIENT, kept)
      expect(crashes.some(({ step }) => isFirstSuperblock(step))).toBe(true)
    },
  )
}

test("a page dies at any step of a create", { timeout: HANG_MS }, async () => {
  const crashes = await crashAtEveryStep(createAndComeBack, Victim.PAGE, 0)
  expect(crashes.some(({ step }) => isFirstSuperblock(step))).toBe(true)
})

// Known: a clear takes the draft's catalog row away, and `create` then leaves the files it still made.
test("the site's data is cleared at any step of a create", { timeout: HANG_MS }, async () => {
  const crashes = await crashAtEveryStep(createAndComeBack, Victim.DATA, 0)
  const isLeft = crashes.map(({ found }) => found.length > 0)
  expect(isLeft.includes(true)).toBe(true)
  // Not before there is a row to lose, and not once the workspace is published.
  expect(isLeft.at(0)).toBe(false)
  expect(isLeft.at(-1)).toBe(false)
})
