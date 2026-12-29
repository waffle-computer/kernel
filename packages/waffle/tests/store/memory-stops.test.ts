import { afterAll, test } from "bun:test"
import { Core } from "../kernel/core/builds.ts"
import { coreFile } from "../kernel/core/files.ts"
import { changes, stopChange } from "../kernel/core/stopped-memory.ts"
import { chooseCore } from "../kernel/core/version.ts"
import { makeWorld } from "../kernel/world.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../kernel/scene.ts"

// Recovery runs on the selected build. Only the Worker that stops needs instrumentation.
const core = await chooseForFile(afterAll)
if (core !== Core.TYPESCRIPT) {
  const next = makeWorld(true)
  if (core === Core.RUST) await chooseCore(Core.CHECKED, coreFile)
  for (const [name, change] of Object.entries(changes))
    test(
      `memory counts after every interruption to ${name}`,
      () => stopChange(name, change, next),
      ALL_STEPS_HANG_MS,
    )
}
