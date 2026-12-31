import { afterAll, test } from "bun:test"
import { Core } from "../kernel/core/builds.ts"
import { coreFile } from "../kernel/core/files.ts"
import { changes, stopChange } from "../kernel/core/stopped-memory.ts"
import { prepareCore } from "../kernel/core/version.ts"
import { makeWorld } from "../kernel/world.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../kernel/scene.ts"

// The Worker that stops needs a build with steps. The next one recovers with the build that everybody gets.
const core = await chooseForFile(afterAll)
if (core === Core.CHECKED || core === Core.LOADS) {
  const [plain, stepped] = await Promise.all([
    prepareCore(Core.RUST, coreFile),
    prepareCore(core, coreFile),
  ])
  plain()
  const next = makeWorld(true)
  stepped()
  for (const [name, change] of Object.entries(changes))
    test(
      `memory counts after every interruption to ${name}`,
      () => stopChange(name, change, next),
      ALL_STEPS_HANG_MS,
    )
}
