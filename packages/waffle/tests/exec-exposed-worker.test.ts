import { afterEach, expect, spyOn, test } from "bun:test"
import { ProcessImages } from "../browser/process-broker/process-images.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { ProcessExitKind } from "../proc/types.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntimeWith } from "../runtime.js"
import { execCaller, NOOP_EXIT } from "./fixtures/exec-noop-guests.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { RuntimeQuotaHarness, type TrackedRealWorker } from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

useGlobalWorkerRestore(afterEach)

const PREVIEW1 = "waffle-preview1"

const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

type TestRuntime = ReturnType<typeof createRuntimeWith>
type Command = ReturnType<TestRuntime["spawn"]>

interface BetweenPrograms {
  readonly harness: RuntimeQuotaHarness
  readonly runtime: TestRuntime
  readonly command: Command
  /** The Worker the exec was keeping. Once stopped, it keeps its slot until it exits. */
  readonly oldWorker: TrackedRealWorker
  /** Settles once the new program's launch was refused and waits. */
  readonly waiting: Promise<void>
  readonly errors: unknown[]
}

interface Interruption {
  /** Runs when the old program is gone and the new one has not launched. */
  readonly between: (runtime: TestRuntime, command: Command) => void
  /** Run it earlier, while the old program's files are handed over. */
  readonly retiring?: true
  readonly refuseStop?: Error
}

/** Embedder code can now reach the processes, so the exec gives up the Worker it was keeping. */
const EXPOSED: Interruption = {
  between: (runtime) => void runtime.processes().catch(() => {}),
}

/**
 * A page with two Worker slots and no spare, whose one program execs in place. A Worker that never
 * proves its exit stays charged, so each page has its own ledger.
 */
function interruptExec(
  interruption: Interruption,
  body: (fixture: BetweenPrograms) => Promise<void>,
): Promise<void> {
  return withIsolatedLedger(platform, () => runInterruptedExec(interruption, body))
}

async function runInterruptedExec(
  { between, retiring, refuseStop }: Interruption,
  body: (fixture: BetweenPrograms) => Promise<void>,
): Promise<void> {
  const harness = new RuntimeQuotaHarness()
  const { clock } = manualClock()
  const restore = harness.install()
  const errors: unknown[] = []
  const runtime = createRuntimeWith(
    { sharedMemory: platform, filesystem: { storage: "memory" } },
    {
      mainSpareClock: clock,
      mainSpareLocks: () => harness.locks as unknown as LockManager,
      onError: (error) => errors.push(error),
    },
  )
  const { stopReplacing, launchWorker } = ProcessImages.prototype
  const interrupted = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  let command: Command | undefined
  const { retirePredecessor } = SharedFilesystem.prototype
  const interrupt = () => {
    between(runtime, command!)
    interrupted.resolve()
  }
  const stop = spyOn(ProcessImages.prototype, "stopReplacing").mockImplementation(async function (
    this: ProcessImages,
    ...args
  ) {
    await stopReplacing.apply(this, args)
    if (!retiring) interrupt()
  })
  const retire = spyOn(SharedFilesystem.prototype, "retirePredecessor").mockImplementation(
    async function (this: SharedFilesystem, ...args) {
      if (retiring) interrupt()
      await retirePredecessor.apply(this, args)
    },
  )
  const launch = spyOn(ProcessImages.prototype, "launchWorker").mockImplementation(function (
    this: ProcessImages,
    ...args
  ) {
    try {
      return launchWorker.apply(this, args)
    } catch (error) {
      waiting.resolve()
      throw error
    }
  })
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "exec-exposed-worker",
        programs: [
          { path: "/bin/caller", source: async () => execCaller("/bin/noop") },
          { path: "/bin/noop", source: async () => NOOP_EXIT },
        ],
      }),
    ])
    harness.slotCap = 2
    harness.holdTerminated = ({ name }) => name === PREVIEW1
    if (refuseStop) {
      harness.terminateFailure = ({ name }) => (name === PREVIEW1 ? refuseStop : undefined)
    }
    command = runtime.spawn("/bin/caller")
    await interrupted.promise
    const oldWorker = harness.countedWorkers(PREVIEW1)[0]!
    await body({ harness, runtime, command, oldWorker, waiting: waiting.promise, errors })
  } finally {
    stop.mockRestore()
    retire.mockRestore()
    launch.mockRestore()
    harness.releaseAll()
    await runtime.dispose().catch(() => {})
    // A Worker that the browser refused to stop is still there.
    for (const entry of harness.tracked) entry.completePhysicalExit()
    restore()
  }
}

test(
  "an exec that lost its Worker starts the new program in that Worker's slot",
  () =>
    interruptExec(EXPOSED, async ({ harness, command, oldWorker, waiting }) => {
      await waiting
      expect(oldWorker.terminated).toBe(true)
      expect(harness.countedWorkers(PREVIEW1)).toHaveLength(1)
      oldWorker.completePhysicalExit()
      expect((await command.result).exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    }),
  SUBPROCESS_TEST_MS,
)

test(
  "a kill ends an exec that waits for a Worker that never leaves",
  () =>
    interruptExec(EXPOSED, async ({ harness, runtime, command, oldWorker, waiting }) => {
      await waiting
      const made = harness.tracked.length
      expect((await command.kill()).exit?.kind).toBe(ProcessExitKind.SIGNALED)
      expect(oldWorker.exited).toBe(false)
      expect(harness.tracked).toHaveLength(made)
      harness.releaseAll()
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
    }),
  SUBPROCESS_TEST_MS,
)

test(
  "a kill ends an exec whose old Worker is stopped while its files are handed over, and never leaves",
  () =>
    interruptExec({ ...EXPOSED, retiring: true }, async ({ harness, command, oldWorker }) => {
      await eventually(() => oldWorker.terminated, true)
      const made = harness.tracked.length
      expect((await command.kill()).exit?.kind).toBe(ProcessExitKind.SIGNALED)
      expect(oldWorker.exited).toBe(false)
      expect(harness.tracked).toHaveLength(made)
    }),
  SUBPROCESS_TEST_MS,
)

test(
  "the page closes while an exec waits for a Worker that never leaves",
  () =>
    interruptExec(EXPOSED, async ({ harness, runtime, command, oldWorker, waiting }) => {
      await waiting
      const made = harness.tracked.length
      await runtime.dispose()
      await command.result.catch(() => {})
      expect(oldWorker.exited).toBe(false)
      expect(harness.tracked).toHaveLength(made)
    }),
  SUBPROCESS_TEST_MS,
)

test(
  "a program killed after its old image stopped and before its new one launches still ends",
  () =>
    interruptExec(
      { between: (_runtime, command) => void command.kill() },
      async ({ harness, command, oldWorker }) => {
        expect((await command.result).exit?.kind).toBe(ProcessExitKind.SIGNALED)
        expect(oldWorker.terminated).toBe(true)
        expect(oldWorker.exited).toBe(false)
        expect(harness.countedWorkers(PREVIEW1)).toHaveLength(1)
      },
    ),
  SUBPROCESS_TEST_MS,
)

const refuseStop = new Error("the browser refused to stop the Worker")

test(
  "an exec whose old Worker cannot be stopped reports it and starts nothing",
  () =>
    interruptExec({ ...EXPOSED, refuseStop }, async ({ harness, command, errors }) => {
      harness.slotCap = Number.POSITIVE_INFINITY
      expect((await command.result).exit?.kind).toBe(ProcessExitKind.SIGNALED)
      expect(harness.countedWorkers(PREVIEW1)).toHaveLength(1)
      expect(errors).toEqual([refuseStop])
    }),
  SUBPROCESS_TEST_MS,
)
