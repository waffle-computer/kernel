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
for (const kept of [0, 1, 4095]) {
  const torn = kept > 0
  test(
    `a Worker dies at any step of the first boot, with ${kept} bytes of its write kept`,
    { timeout: HANG_MS },
    async () => {
      const crashes = await crashAtEveryStep(bootAndComeBack, Victim.CLIENT, kept)
      expect(crashes.some(({ step }) => isFirstSuperblock(step))).toBe(true)
      for (const { step, found } of crashes)
        expect({ step, startedOver: found }).toEqual({
          step,
          startedOver: torn && isFirstSuperblock(step),
        })
    },
  )
}

test("a page dies at any step of the first boot", { timeout: HANG_MS }, async () => {
  const crashes = await crashAtEveryStep(bootAndComeBack, Victim.PAGE, 0)
  expect(crashes.filter(({ found }) => found)).toEqual([])
})
