import { afterEach, expect, test } from "bun:test"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { hardwareImports } from "./fixtures/hardware-guest.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SleepObserver, sleepPlatform, SLEPT, WOKE } from "./sleep-observer.js"
import { prepareSleepLeaf, SLEEP_ARENA } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const PATH = "/bin/sleep-media"

/** The start request of every program image, in launch order. */
function recordStarts() {
  const starts: RuntimeWorkerRequest[] = []
  swapGlobalWorker(
    class extends Worker {
      override postMessage(
        message: unknown,
        options?: Transferable[] | StructuredSerializeOptions,
      ) {
        const request = Array.isArray(message) ? message[0] : message
        if (request?.runtimeProcess) starts.push(request)
        if (Array.isArray(options)) super.postMessage(message, options)
        else super.postMessage(message, options)
      }
    },
  )
  return starts
}

async function readLine(selected: boolean) {
  const prepared = await prepareSleepLeaf(SLEEP_ARENA, { imports: hardwareImports })
  await withIsolatedLedger(sleepPlatform, async () => {
    const starts = recordStarts()
    const observer = new SleepObserver()
    const runtime = createRuntime({
      sharedMemory: sleepPlatform,
      filesystem: { storage: "memory" },
    })
    try {
      const program = { path: PATH, source: async () => prepared.bytes, prepared: prepared.receipt }
      await installPrograms(runtime, [
        defineProgramPackage({ name: "sleep-media", programs: [program] }),
      ])
      const media = selected ? (await runtime.media()).createMediaSession() : undefined
      const terminal = runtime.openTerminal()
      const command = runtime.spawn(PATH, [], { terminal, media })
      if (!selected) await observer.settled(1, command.result)
      expect(terminal.write(new TextEncoder().encode("K\n"))).toBe(2)
      const { exit } = await bounded(command.result, 30_000, "terminal read")
      expect(exit).toMatchObject({ code: "K".charCodeAt(0) })
      expect(starts).toHaveLength(selected ? 1 : 2)
      expect(starts[0]!.media !== undefined).toBe(selected)
      expect(starts[0]!.sleepControl === undefined).toBe(selected)
      expect(observer.trace).toEqual(selected ? [] : SLEPT.concat(WOKE))
    } finally {
      observer.restore()
      await runtime.dispose()
    }
  })
}

test(
  "a program that holds a media grant never gets the means to sleep",
  () => readLine(true),
  90_000,
)
test("a program that only imports media sleeps and wakes", () => readLine(false), 90_000)
