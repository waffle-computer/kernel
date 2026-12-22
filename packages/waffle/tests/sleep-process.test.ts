import { afterEach, expect, test } from "bun:test"
import type { RuntimeWorkerMessage } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { OwnerPageType } from "../proc/owner/message-types.js"
import type { OwnerPageMessage } from "../proc/owner/service.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { prepareSleepLeaf, SLEEP_ARENA } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

// Observe the built-in owner without handing the process service to an adapter.
function observeSleep() {
  const settled = Promise.withResolvers<void>()
  const refused = Promise.withResolvers<void>()
  const trace: string[] = []
  const hints: string[] = []
  function observeGuest({ data }: MessageEvent<RuntimeWorkerMessage>) {
    if (data.type === WorkerMessageType.SLEEP_ELIGIBLE) hints.push(data.type)
    if (data.type !== WorkerMessageType.SLEEP_REFUSED) return
    hints.push(data.type)
    refused.resolve()
  }
  let source: number | undefined
  function observe({ data }: MessageEvent<OwnerPageMessage>) {
    if (data.type === OwnerPageType.SLEEP_COMMITTED) source = data.joinKey.sourceImageKey
    if (data.type === OwnerPageType.IMAGE_SETTLED && source === data.key) {
      trace.push(data.type)
      settled.resolve()
    }
    if (
      data.type === OwnerPageType.SLEEP_BEGIN ||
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
        if (options?.name === "waffle-preview1") this.addEventListener("message", observeGuest)
        if (options?.name === "waffle-process-owner") this.addEventListener("message", observe)
      }
    },
  )
  return { trace, hints, settled: settled.promise, refused: refused.promise, restore }
}

const Input = { QUEUED: "queued", REFUSED: "refused", SETTLED: "settled" } as const

async function readLine(point: (typeof Input)[keyof typeof Input]) {
  const ready = point === Input.QUEUED
  const refused = point === Input.REFUSED
  // The generated preflight must refuse a misaligned arena before reserving an owner turn.
  const prepared = await prepareSleepLeaf(refused ? SLEEP_ARENA + 1 : SLEEP_ARENA)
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
        const signal = refused ? probe.refused : probe.settled
        await bounded(Promise.race([signal, command.result]), 30_000, "idle sleep")
        if (refused) expect(probe.hints).toContain(WorkerMessageType.SLEEP_REFUSED)
        expect(probe.trace).toEqual(
          refused
            ? []
            : [
                OwnerPageType.SLEEP_BEGIN,
                OwnerPageType.SLEEP_COMMITTED,
                OwnerPageType.IMAGE_SETTLED,
              ],
        )
        expect(terminal.write(input)).toBe(input.length)
      }
      const result = await bounded(command.result, 30_000, "PTY read")
      expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: input[0] })
      if (refused)
        expect(probe.hints).toEqual([
          WorkerMessageType.SLEEP_ELIGIBLE,
          WorkerMessageType.SLEEP_REFUSED,
        ])
      const woke = [
        OwnerPageType.SLEEP_BEGIN,
        OwnerPageType.SLEEP_COMMITTED,
        OwnerPageType.IMAGE_SETTLED,
        OwnerPageType.WAKE_REQUEST,
        OwnerPageType.WAKE_COMMITTED,
      ]
      expect(probe.trace).toEqual(point === Input.SETTLED ? woke : [])
    } finally {
      probe.restore()
      await runtime.dispose()
    }
  })
}

test(
  "a private process reads queued PTY input without sleeping",
  () => readLine(Input.QUEUED),
  90_000,
)
test(
  "a private process wakes on PTY input after its first image has settled",
  () => readLine(Input.SETTLED),
  90_000,
)

test(
  "preflight refusal retries the same PTY read without sleeping",
  () => readLine(Input.REFUSED),
  90_000,
)
