import { expect, test } from "bun:test"
import { isFull } from "../effort.ts"
import { crashAcross, isFirstSuperblock, type Scenario } from "./crash-sweep.ts"
import { Victim } from "./site.ts"
import { Task, WorkspaceSite } from "./workspace-site.ts"
import { buildPrograms } from "./workspaces-suite.ts"

// Not named `.test.ts`: it needs the simulator's packages, which `bun run test` does not install.

const CREATE = [{ task: Task.CREATE, tab: 0, pick: 0 }]
/** Only for a run that hangs. */
const HANG_MS = 180_000

const programs = await buildPrograms()

/**
 * Crash a site's first `create`, come back, and check all there is to check: the site lists no
 * stranger, makes a new workspace, fills and reads it, and keeps no files of the first one, except
 * for the volumes it answers, which a clear may leave behind.
 */
const scenario: Scenario<readonly string[]> = async (world, options, crash) => {
  const app = new WorkspaceSite(world, programs, options)
  await app.live({ commands: CREATE, crash })
  await app.comeBack()
  return { site: app.site, found: app.leftByClear }
}

test(
  "a Worker dies at any step of a create, however much of its write is kept",
  { timeout: HANG_MS },
  async () => {
    const torn = [1, 100, 4095]
    const crashes = await crashAcross({ scenario, victim: Victim.CLIENT, torn })
    const first = crashes.filter(({ step }) => isFirstSuperblock(step))
    expect(first.map(({ kept }) => kept)).toEqual([0].concat(torn))
  },
)

test("a page dies at any step of a create", { timeout: HANG_MS }, async () => {
  const crashes = await crashAcross({ scenario, victim: Victim.PAGE, torn: [] })
  expect(crashes.some(({ step }) => isFirstSuperblock(step))).toBe(true)
})

// A clear takes the draft's catalog row away. Files that `create` still makes after it stay, which
// ADR 011 accepts. Everything else has to be as after any other crash.
test("the site's data is cleared at any step of a create", { timeout: HANG_MS }, async () => {
  const crashes = await crashAcross({ scenario, victim: Victim.DATA, torn: [] })
  const isLeft = crashes.map(({ found }) => found.length > 0)
  // The steps that leave files are few, and a sample can miss them. If none does, the limit is gone.
  if (isFull) expect(isLeft).toContain(true)
  // Not before there is a row to lose, and not once the workspace is published.
  expect(isLeft.at(0)).toBe(false)
  expect(isLeft.at(-1)).toBe(false)
})
