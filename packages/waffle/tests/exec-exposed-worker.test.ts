import { afterEach, expect, spyOn, test } from "bun:test"
import { ProcessImages } from "../browser/process-broker/process-images.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntimeWith } from "../runtime.js"
import { execCaller, NOOP_EXIT } from "./fixtures/exec-noop-guests.js"
import { RuntimeQuotaHarness, type TrackedRealWorker } from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

useGlobalWorkerRestore(afterEach)

const PREVIEW1 = "waffle-preview1"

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
  readonly refuseStop?: Error
}

/** Embedder code can now reach the processes, so the exec gives up the Worker it was keeping. */
const EXPOSED: Interruption = {
  between: (runtime) => void runtime.processes().catch(() => {}),
}

/** A page with two Worker slots and no spare, whose one program execs in place. */
async function interruptExec(
  { between, refuseStop }: Interruption,
  body: (fixture: BetweenPrograms) => Promise<void>,
): Promise<void> {
  const harness = new RuntimeQuotaHarness()
  const { clock } = manualClock()
  const restore = harness.install()
  const errors: unknown[] = []
  const runtime = createRuntimeWith(
    { filesystem: { storage: "memory" } },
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
  const stop = spyOn(ProcessImages.prototype, "stopReplacing").mockImplementation(async function (
    this: ProcessImages,
    ...args
  ) {
    await stopReplacing.apply(this, args)
    between(runtime, command!)
    interrupted.resolve()
  })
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
    harness.holdAllTerminated = true
    if (refuseStop) {
      harness.terminateFailure = ({ name }) => (name === PREVIEW1 ? refuseStop : undefined)
    }
    command = runtime.spawn("/bin/caller")
    await interrupted.promise
    const oldWorker = harness.countedWorkers(PREVIEW1)[0]!
    await body({ harness, runtime, command, oldWorker, waiting: waiting.promise, errors })
  } finally {
    stop.mockRestore()
    launch.mockRestore()
    harness.terminateFailure = undefined
    harness.slotCap = Number.POSITIVE_INFINITY
    harness.holdAllTerminated = false
    harness.releaseAllHeldExits()
    await runtime.dispose().catch(() => {})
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
      harness.holdAllTerminated = false
      harness.releaseAllHeldExits()
      expect((await runtime.run("/bin/noop")).exit?.code).toBe(0)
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
