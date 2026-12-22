import { afterEach, expect, spyOn, test } from "bun:test"
import { SharedFsSleepLanes } from "../browser/shared-fs-sleep.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SleepObserver, sleepPlatform } from "./sleep-observer.js"
import { prepareSleepLeaf, SLEEP_ARENA } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const PATH = "/bin/sleep-loss"
const LANE = { ATTACHED: "is awake", LEAVING: "is falling asleep", GONE: "is asleep" } as const

/** Collect the filesystem kernel's Worker, to crash it under the runtime. */
function watchKernel(): Worker[] {
  const kernels: Worker[] = []
  swapGlobalWorker(
    class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (options?.name === "waffle-fs") kernels.push(this)
      }
    },
  )
  return kernels
}

/** Report the sleeper's lane as it starts to leave the kernel, and once it has left. */
function watchDetach() {
  const leaving = Promise.withResolvers<void>()
  const gone = Promise.withResolvers<void>()
  const { detach } = SharedFsSleepLanes.prototype
  const spy = spyOn(SharedFsSleepLanes.prototype, "detach").mockImplementation(function (
    this: SharedFsSleepLanes,
    ...args
  ) {
    const pending = detach.apply(this, args)
    leaving.resolve()
    pending.then(() => gone.resolve(), gone.reject)
    return pending
  })
  return { leaving: leaving.promise, gone: gone.promise, restore: () => spy.mockRestore() }
}

for (const lane of Object.values(LANE)) {
  test(`a program that ${lane} exits with 1 when the kernel is lost`, async () => {
    const prepared = await prepareSleepLeaf(SLEEP_ARENA, {})
    await withIsolatedLedger(sleepPlatform, async () => {
      const kernels = watchKernel()
      const observer = new SleepObserver()
      const detach = watchDetach()
      const runtime = createRuntime({
        sharedMemory: sleepPlatform,
        filesystem: { storage: "memory" },
      })
      try {
        const program = {
          path: PATH,
          source: async () => prepared.bytes,
          prepared: prepared.receipt,
        }
        await installPrograms(runtime, [
          defineProgramPackage({ name: "sleep-loss", programs: [program] }),
        ])
        const command = runtime.spawn(PATH, [], { terminal: runtime.openTerminal() })
        if (lane === LANE.ATTACHED) await observer.eligible(1, command.result)
        if (lane === LANE.LEAVING) await bounded(detach.leaving, 30_000, "detach")
        if (lane === LANE.GONE) await bounded(detach.gone, 30_000, "detached")
        expect(kernels).toHaveLength(1)
        kernels[0]!.dispatchEvent(new ErrorEvent("error", { message: "injected kernel crash" }))
        const { exit } = await bounded(command.result, 30_000, "exit")
        expect(exit).toEqual({ kind: ProcessExitKind.EXITED, code: 1, status: 1 })
      } finally {
        observer.restore()
        detach.restore()
        await runtime.dispose()
      }
    })
  }, 60_000)
}
