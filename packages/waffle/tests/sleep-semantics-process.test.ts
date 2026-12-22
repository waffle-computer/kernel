import { afterEach, expect, test } from "bun:test"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import type { RuntimeWorkerMessage } from "../browser/worker/contracts.js"
import { SLEEP_YIELD_RC } from "../core/control/sleep.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { EVENTTYPE_FD_READ } from "../core/wasi/constants.js"
import { SubscriptionRecord } from "../core/wasi/poll-layout.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { WasmSleepImport } from "../memory/wasm-format.js"
import { OwnerPageType } from "../proc/owner/message-types.js"
import type { OwnerPageMessage } from "../proc/owner/service.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SLEEP_ARENA } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const HANG_MS = 30_000
const GUEST_WORKER = "waffle-preview1"
const OWNER_WORKER = "waffle-process-owner"
const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

const Mem = { SUBS: 256, IOV: 320, COUNT: 336, MASK: 344, EVENTS: 384, LINE: 512 } as const

/** Poll standard input under a temporary mask, then read the line and exit with its first byte. */
async function pollLeaf() {
  const arena = `(i32.const ${SLEEP_ARENA}) (i32.const ${ContinuationAbi.static_arena.bytes})`
  const program = await compileWat(
    "sleep-poll.wat",
    `(module
      (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.PPOLL}" (func $poll (param i32 i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESERVE}" (func $reserve (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESUME}" (func $resume (result i32)))
      (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 2 4)
      (global $ref funcref (ref.null func))
      (data (i32.const ${Mem.IOV}) "\\00\\02\\00\\00\\07\\00\\00\\00")
      (func (export "_start") (local $rc i32)
        (drop (global.get $ref))
        (i32.store8 (i32.const ${Mem.SUBS + SubscriptionRecord.Type}) (i32.const ${EVENTTYPE_FD_READ}))
        (loop $retry
          (local.set $rc (call $poll (i32.const ${Mem.SUBS}) (i32.const ${Mem.EVENTS})
            (i32.const 1) (i32.const ${Mem.COUNT}) (i32.const ${Mem.MASK})))
          (if (i32.eqz (local.get $rc)) (then
            (if (i32.ne (i32.load (i32.const ${Mem.COUNT})) (i32.const 1)) (then unreachable))
            (if (call $read (i32.const 0) (i32.const ${Mem.IOV}) (i32.const 1) (i32.const ${Mem.COUNT}))
              (then unreachable))
            (call $exit (i32.load8_u (i32.const ${Mem.LINE})))))
          (if (i32.ne (local.get $rc) (i32.const ${SLEEP_YIELD_RC})) (then unreachable))
          (if (call $reserve ${arena}) (then unreachable))
          (drop (call $suspend ${arena}))
          (if (call $resume) (then unreachable))
          (br $retry))))`,
  )
  const prepare = await loadWafflify()
  return prepare(program, InterruptProfile.Ordinary)
}

/** Watch the built-in Workers: every guest start, and the sleep of the only program. */
function observe() {
  const settled = Promise.withResolvers<void>()
  const trace: string[] = []
  let guests = 0
  let source: number | undefined
  const onGuest = ({ data }: MessageEvent<RuntimeWorkerMessage>) => {
    if (data.type === WorkerMessageType.SLEEP_REFUSED) trace.push(data.type)
  }
  const onOwner = ({ data }: MessageEvent<OwnerPageMessage>) => {
    if (data.type === OwnerPageType.SLEEP_COMMITTED) source = data.joinKey.sourceImageKey
    if (data.type === OwnerPageType.SLEEP_COMMITTED || data.type === OwnerPageType.WAKE_COMMITTED)
      trace.push(data.type)
    if (data.type === OwnerPageType.IMAGE_SETTLED && data.key === source) settled.resolve()
  }
  const restore = swapGlobalWorker(
    class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (options?.name === OWNER_WORKER) this.addEventListener("message", onOwner)
        if (options?.name !== GUEST_WORKER) return
        guests++
        this.addEventListener("message", onGuest)
      }
    },
  )
  return { settled: settled.promise, trace, restore, guests: () => guests }
}

test("one idle poller with nothing else launched sleeps on its own and wakes for input", async () => {
  const prepared = await pollLeaf()
  const path = "/bin/sleep-poll"
  await withIsolatedLedger(platform, async () => {
    const probe = observe()
    const runtime = createRuntime({ sharedMemory: platform, filesystem: { storage: "memory" } })
    try {
      const program = { path, source: async () => prepared.bytes, prepared: prepared.receipt }
      await installPrograms(runtime, [
        defineProgramPackage({ name: "sleep-poll", programs: [program] }),
      ])
      const terminal = runtime.openTerminal()
      const command = runtime.spawn(path, [], { terminal })
      await bounded(Promise.race([probe.settled, command.result]), HANG_MS, "idle sleep")
      expect(probe.trace).toEqual([OwnerPageType.SLEEP_COMMITTED])
      expect(probe.guests()).toBe(1)
      const input = new TextEncoder().encode("K\n")
      expect(terminal.write(input)).toBe(input.length)
      const { exit } = await bounded(command.result, HANG_MS, "PTY poll")
      expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: input[0] })
      expect(probe.trace).toEqual([OwnerPageType.SLEEP_COMMITTED, OwnerPageType.WAKE_COMMITTED])
    } finally {
      probe.restore()
      await runtime.dispose()
    }
  })
}, 90_000)
