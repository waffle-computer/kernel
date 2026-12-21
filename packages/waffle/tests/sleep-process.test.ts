import { afterEach, expect, test } from "bun:test"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { OwnerPageType } from "../proc/owner/message-types.js"
import type { OwnerPageMessage } from "../proc/owner/service.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { prepareSleepLeaf } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

// Observe the built-in owner without handing the process service to an adapter.
function observeSleep() {
  const settled = Promise.withResolvers<void>()
  const trace: string[] = []
  let source: number | undefined
  function observe({ data }: MessageEvent<OwnerPageMessage>) {
    if (data.type === OwnerPageType.SLEEP_COMMITTED) source = data.joinKey.sourceImageKey
    if (data.type === OwnerPageType.IMAGE_SETTLED && source === data.key) {
      trace.push(data.type)
      settled.resolve()
    }
    if (
      data.type === OwnerPageType.SLEEP_COMMITTED ||
      data.type === OwnerPageType.SLEEP_ABORTED ||
      data.type === OwnerPageType.WAKE_REQUEST ||
      data.type === OwnerPageType.WAKE_REJECTED ||
      data.type === OwnerPageType.WAKE_COMMITTED
    )
      trace.push(data.type)
  }
  const restore = swapGlobalWorker(
    class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (options?.name === "waffle-process-owner") this.addEventListener("message", observe)
      }
    },
  )
  return { trace, settled: settled.promise, restore }
}

async function readLine(ready: boolean) {
  const prepared = await prepareSleepLeaf()
  const path = "/bin/sleep-read"
  await withIsolatedLedger(platform, async () => {
    const probe = observeSleep()
    const runtime = createRuntime({ sharedMemory: platform, filesystem: { storage: "memory" } })
    try {
      const program = { path, source: async () => prepared.bytes, prepared: prepared.receipt }
      await installPrograms(runtime, [
        defineProgramPackage({ name: "sleep-read", programs: [program] }),
      ])
      const terminal = runtime.openTerminal()
      const input = new TextEncoder().encode("K\n")
      if (ready) expect(terminal.write(input)).toBe(input.length)
      const command = runtime.spawn(path, [], { terminal })
      if (!ready) {
        await bounded(Promise.race([probe.settled, command.result]), 30_000, "idle sleep")
        expect(probe.trace).toEqual([OwnerPageType.SLEEP_COMMITTED, OwnerPageType.IMAGE_SETTLED])
        expect(terminal.write(input)).toBe(input.length)
      }
      const result = await bounded(command.result, 30_000, "PTY read")
      expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: input[0] })
      const woke = [
        OwnerPageType.SLEEP_COMMITTED,
        OwnerPageType.IMAGE_SETTLED,
        OwnerPageType.WAKE_REQUEST,
        OwnerPageType.WAKE_COMMITTED,
      ]
      expect(probe.trace).toEqual(ready ? [] : woke)
    } finally {
      probe.restore()
      await runtime.dispose()
    }
  })
}

test("a private process reads queued PTY input without sleeping", () => readLine(true), 90_000)
test(
  "a private process wakes on PTY input after its first image has settled",
  () => readLine(false),
  90_000,
)
