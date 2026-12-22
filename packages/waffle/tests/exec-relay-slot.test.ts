import { afterEach, expect, test } from "bun:test"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntimeWith } from "../runtime.js"
import { execCaller, NOOP_EXIT } from "./fixtures/exec-noop-guests.js"
import { RuntimeQuotaHarness, type TrackedRealWorker } from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { until } from "./threads-runtime-regression-controls.js"

useGlobalWorkerRestore(afterEach)

const NOTIFY = "waffle-notify"

const live = (entries: readonly TrackedRealWorker[]) => entries.filter((entry) => !entry.exited)

/** A page whose only Worker is a standing spare. A stopped Worker keeps its slot until told. */
async function withSpare(
  body: (
    harness: RuntimeQuotaHarness,
    runtime: ReturnType<typeof createRuntimeWith>,
  ) => Promise<void>,
) {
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
        name: "exec-relay-slot",
        programs: [
          { path: "/bin/caller", source: async () => execCaller("/bin/noop") },
          { path: "/bin/noop", source: async () => NOOP_EXIT },
        ],
      }),
    ])
    expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
    await until(() => live(harness.tracked).length === 1)
    harness.holdAllTerminated = true
    await body(harness, runtime)
  } finally {
    harness.slotCap = Number.POSITIVE_INFINITY
    harness.holdAllTerminated = false
    harness.releaseAllHeldExits()
    await runtime.dispose().catch(() => {})
    restore()
  }
}

for (const [slots, room] of [
  [2, "no slot is left for a spare"],
  [3, "a spare has the last slot"],
] as const) {
  test(
    `an in-place exec keeps its program's relay when ${room}`,
    () =>
      withSpare(async (harness, runtime) => {
        const relays = harness.countedWorkers(NOTIFY).length
        harness.slotCap = slots
        const { exit } = await runtime.run("/bin/caller")
        expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
        expect(harness.quotaErrors).not.toContain(NOTIFY)
        expect(harness.countedWorkers(NOTIFY)).toHaveLength(relays + 1)
      }),
    SUBPROCESS_TEST_MS,
  )
}
