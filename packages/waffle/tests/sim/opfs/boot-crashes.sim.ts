import { expect, test } from "bun:test"
import { crashAcross, isFirstSuperblock, type Scenario } from "./crash-sweep.ts"
import { End, RuntimeSite, Task } from "./runtime-site.ts"
import { buildRuntime } from "./runtime-suite.ts"
import { Victim } from "./site.ts"

// Not named `.test.ts`: it needs the simulator's packages, which `bun run test` does not install.

const READ = [{ task: Task.READ, tab: 0, pick: 0 }]
/** Only for a run that hangs. */
const HANG_MS = 180_000

const programs = await buildRuntime()

/** Crash a site's first boot, come back, and check that the filesystem opens and works. */
const scenario: Scenario<undefined> = async (world, options, crash) => {
  const app = new RuntimeSite(world, programs, options)
  await app.live({ commands: READ, crash, end: End.CLOSE })
  await app.finish()
  return { site: app.site, found: undefined }
}

// A named root is formatted by its first mount, and no catalog row says that it is unfinished. A
// write that was cut short alone has to tell the next mount.
test(
  "a Worker dies at any step of the first boot, however much of its write is kept",
  { timeout: HANG_MS },
  async () => {
    // Less than the marker of an unfinished format, just the marker, and most of its record.
    // Then parts of a superblock.
    const torn = [1, 8, 15, 100, 4092, 4095]
    const crashes = await crashAcross({ scenario, victim: Victim.CLIENT, torn })
    const first = crashes.filter(({ step }) => isFirstSuperblock(step))
    expect(first.map(({ kept }) => kept)).toEqual([0].concat(torn))
  },
)

test("a page dies at any step of the first boot", { timeout: HANG_MS }, async () => {
  const crashes = await crashAcross({ scenario, victim: Victim.PAGE, torn: [] })
  expect(crashes.some(({ step }) => isFirstSuperblock(step))).toBe(true)
})
