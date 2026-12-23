import { afterEach, expect, test } from "bun:test"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntimeWith } from "../runtime.js"
import { NOOP_EXIT } from "./fixtures/exec-noop-guests.js"
import { RuntimeQuotaHarness } from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { guestModule, spawnImport } from "./threads-guest-module.js"
import { until } from "./threads-runtime-regression-controls.js"

useGlobalWorkerRestore(afterEach)

const THREADED = guestModule({ imports: [spawnImport], initial: [] })

for (const [kind, path] of [
  ["an installed program", "/bin/threaded"],
  ["a program file", "/threaded.wasm"],
] as const) {
  test(
    `closing the page while ${kind} waits for a Worker slot starts nothing and succeeds`,
    async () => {
      const harness = new RuntimeQuotaHarness()
      const { clock } = manualClock()
      const restore = harness.install()
      const runtime = createRuntimeWith(
        { filesystem: { storage: "memory" } },
        { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
      )
      try {
        await installPrograms(runtime, [
          defineProgramPackage({
            name: "closed-page",
            programs: [
              { path: "/bin/noop", source: async () => NOOP_EXIT },
              { path: "/bin/threaded", source: async () => THREADED },
            ],
          }),
        ])
        await runtime.filesystem.writeFile("/threaded.wasm", THREADED, { mode: 0o755 })
        await runtime.run("/bin/noop")
        // Only the spare is left. A threaded program cannot take it, so its launch stops the spare
        // and waits for the slot.
        await until(() => harness.liveCountedSlots === 1)
        const [spare] = harness.spares().filter((entry) => !entry.exited)
        harness.slotCap = 2
        harness.holdAllTerminated = true
        const command = runtime.spawn(path)
        await until(() => spare!.terminated)
        const made = harness.tracked.length

        const closing = runtime.dispose()
        harness.holdAllTerminated = false
        spare!.completePhysicalExit()
        await closing
        await command.result.catch(() => {})
        expect(harness.tracked).toHaveLength(made)
      } finally {
        harness.slotCap = Number.POSITIVE_INFINITY
        harness.holdAllTerminated = false
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    },
    SUBPROCESS_TEST_MS,
  )
}
