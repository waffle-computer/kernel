import { expect, test } from "bun:test"
import { crashAtEveryStep, isFirstSuperblock, type Scenario } from "./crash-sweep.ts"
import { End, RuntimeSite, Task } from "./runtime-site.ts"
import { buildRuntime } from "./runtime-suite.ts"
import { Victim } from "./site.ts"

// Not named `.test.ts`: it needs the simulator's packages, which `bun run test` does not install.

const READ = [{ task: Task.READ, tab: 0, pick: 0 }]
/** Only for a run that hangs. */
const HANG_MS = 180_000

const programs = await buildRuntime()

/** Crash a site's first boot, come back, and answer whether the user had to start over. */
const bootAndComeBack: Scenario<boolean> = async (world, options, crash) => {
  const app = new RuntimeSite(world, programs, options)
  await app.live({ commands: READ, crash, end: End.CLOSE })
  const step = app.site.crashedAt
  await app.finish()
  return { step, found: app.startedOver }
}

// A named root is formatted by its first mount, and no catalog row says that it is unfinished. So
// one torn write leaves a volume that only `workspaces.eraseCorrupt` gets rid of.
test(
  "a Worker dies at any step of the first boot, however much of its write is kept",
  { timeout: HANG_MS },
  async () => {
    const torn = [1, 100, 4095]
    const crashes = await crashAtEveryStep(bootAndComeBack, Victim.CLIENT, torn)
    const startedOver = crashes.filter(({ found }) => found)
    expect(startedOver.map(({ step, kept }) => [isFirstSuperblock(step), kept])).toEqual(
      torn.map((kept) => [true, kept]),
    )
  },
)

test("a page dies at any step of the first boot", { timeout: HANG_MS }, async () => {
  const crashes = await crashAtEveryStep(bootAndComeBack, Victim.PAGE)
  expect(crashes.filter(({ found }) => found)).toEqual([])
})
