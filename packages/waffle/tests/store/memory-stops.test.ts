import { afterAll, test } from "bun:test"
import { Core } from "../kernel/core/builds.ts"
import { isInRust } from "../kernel/core/files.ts"
import { changes, stopChange } from "../kernel/core/stopped-memory.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../kernel/scene.ts"

// Only the instrumented module can stop inside a change.
const enabled = isInRust()
if (enabled) await chooseForFile(afterAll, Core.CHECKED)

for (const [name, change] of Object.entries(changes))
  test.skipIf(!enabled)(
    `memory counts after every interruption to ${name}`,
    () => stopChange(name, change),
    ALL_STEPS_HANG_MS,
  )
