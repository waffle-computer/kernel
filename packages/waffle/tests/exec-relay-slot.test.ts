import { afterEach, expect, test } from "bun:test"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntimeWith } from "../runtime.js"
import { execCaller, NOOP_EXIT } from "./fixtures/exec-noop-guests.js"
import {
  flushMicrotasks,
  onLaterMacrotask,
  RuntimeQuotaHarness,
  type TrackedRealWorker,
} from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { until } from "./threads-runtime-regression-controls.js"

useGlobalWorkerRestore(afterEach)

const PREVIEW1 = "waffle-preview1"
const NOTIFY = "waffle-notify"

const live = (entries: readonly TrackedRealWorker[]) => entries.filter((entry) => !entry.exited)

/** A page with one standing spare whose last program execs in place with every slot in use. */
async function withFullPage(
  body: (fixture: {
    harness: RuntimeQuotaHarness
    runtime: ReturnType<typeof createRuntimeWith>
    releaseSpares: () => void
  }) => Promise<void>,
) {
  const harness = new RuntimeQuotaHarness()
  const { clock } = manualClock()
  const restore = harness.install()
  const runtime = createRuntimeWith(
    { filesystem: { storage: "memory" } },
    { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
  )
  const stopped = () =>
    harness.countedWorkers(PREVIEW1).filter((entry) => entry.terminated && !entry.exited)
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
    // The outgoing program, its relay and the spare. A stopped Worker keeps its slot until told.
    harness.slotCap = 3
    harness.holdAllTerminated = true
    await body({
      harness,
      runtime,
      releaseSpares: () => {
        for (const entry of stopped()) entry.completePhysicalExit()
      },
    })
  } finally {
    harness.slotCap = Number.POSITIVE_INFINITY
    harness.holdAllTerminated = false
    harness.releaseAllHeldExits()
    await runtime.dispose().catch(() => {})
    restore()
  }
}

test(
  "an in-place exec whose old relay is slow to exit takes the spare's slot for its new relay",
  () =>
    withFullPage(async ({ harness, runtime, releaseSpares }) => {
      const command = runtime.run("/bin/caller")
      await until(() => harness.quotaErrors.length > 0)
      expect(harness.quotaErrors).toEqual([NOTIFY])
      const oldRelay = harness.countedWorkers(NOTIFY).at(-1)!
      expect(oldRelay.terminated).toBe(true)
      releaseSpares()
      const { exit } = await command
      expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
      expect(oldRelay.exited).toBe(false)
    }),
  SUBPROCESS_TEST_MS,
)

test(
  "a program killed while its in-place exec waits for the spare's slot ends without starting a Worker",
  () =>
    withFullPage(async ({ harness, runtime, releaseSpares }) => {
      const command = runtime.spawn("/bin/caller")
      await until(() => harness.quotaErrors.length > 0)
      const made = harness.tracked.length
      const killed = command.kill()
      await flushMicrotasks()
      harness.holdAllTerminated = false
      onLaterMacrotask(releaseSpares)
      expect((await killed).exit?.kind).toBe(ProcessExitKind.SIGNALED)
      await flushMicrotasks()
      expect(harness.tracked).toHaveLength(made)
      harness.releaseAllHeldExits()
      expect((await runtime.run("/bin/caller")).exit?.code).toBe(0)
    }),
  SUBPROCESS_TEST_MS,
)
