import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import wabt from "wabt"
import { createRuntime, type DisplayGpuClient } from "../runtime.js"
import * as gpu from "../browser/gpu/service.js"
import { createDisplayOwner } from "../browser/display/owner.js"
import {
  GPU_TERMINAL,
  OPEN_CONTROL_BYTES,
  OpenClaim,
  OpenControl,
  OpenStatus,
  READER_CONTROL_BYTES,
  RECORD_RING_HEADER_BYTES,
  ReaderControl,
  ReaderLock,
  SHARED_GRAPHICS_CONNECTION_ID,
} from "../browser/display/protocol.js"
import {
  GPU_COMMAND_HEADER_BYTES,
  GPU_COMPLETION_HEADER_BYTES,
  gpuPayloadLayout,
} from "../browser/display/generated/graphics-layout.js"
import { createGraphicsGuest } from "../browser/gpu/guest.js"
import { RecordRing } from "../browser/gpu/ring.js"
import {
  AttachmentName,
  AttachmentStep,
  DetachWitness,
  ThreadAttachmentEpoch,
  graphicsAttachment,
} from "../browser/process-broker/threads/attachments.js"
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.js"
import { EBADF, EBUSY, EMFILE, ENODEV, EPIPE } from "../core/control/errno.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  PAGE_BYTES,
  pages,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
} from "../memory/reservations.js"
import { Signal } from "../proc/types.js"
import { collectGarbage } from "./collect-garbage.js"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "./fixtures/display/mock-display.js"
import { RecordingTarget } from "./fixtures/gpu/core-fixture.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const compiler = await wabt()

const COMMAND_BYTES = 4096
const COMPLETION_BYTES = 4096
const SHARED_GPU_TOTAL_BYTES =
  OPEN_CONTROL_BYTES +
  (COMMAND_BYTES + RECORD_RING_HEADER_BYTES) +
  (COMPLETION_BYTES + RECORD_RING_HEADER_BYTES) +
  gpuPayloadLayout.byteLength +
  READER_CONTROL_BYTES

const REPLY_KIND_ADAPTER = 1
const REPLY_KIND_DEVICE = 2
const REPLY_KIND_ERROR_SCOPE = 5
const REPLY_KIND_CLOSED = 12
const OP_REQUEST_ADAPTER = 1
const OP_REQUEST_DEVICE = 2
const OP_PUSH_ERROR_SCOPE = 19
const OP_POP_ERROR_SCOPE = 20

function createMockGpuRoot(): RecordingTarget {
  const target = new RecordingTarget()
  const buffers = new Map<number, { destroyed: boolean }>()
  let nextBuf = 1
  target.device.createBuffer = () => {
    const id = nextBuf++
    const entry = { destroyed: false }
    buffers.set(id, entry)
    return {
      destroy: () => {
        entry.destroyed = true
      },
    }
  }
  target.queue.writeBuffer = () => {}
  return target
}

function encodeCommandHex(bytesToEncode: readonly number[]): string {
  return bytesToEncode.map((value) => `\\${value.toString(16).padStart(2, "0")}`).join("")
}

function pushU16(out: number[], value: number): void {
  out.push(value & 0xff, (value >>> 8) & 0xff)
}

function pushU32(out: number[], value: number): void {
  out.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff)
}

/** Encode an `instance.request_adapter` wire command (opcode 1, 40 bytes). */
function requestAdapterRecord(token: number, resultId = 2): number[] {
  const out: number[] = []
  pushU16(out, OP_REQUEST_ADAPTER)
  pushU16(out, 0)
  pushU32(out, 40)
  pushU32(out, resultId)
  pushU32(out, 1)
  pushU32(out, token)
  pushU32(out, 0)
  pushU32(out, 1)
  pushU32(out, 1)
  pushU32(out, 0)
  pushU32(out, 0)
  return out
}

/** Encode an `adapter.request_device` wire command (opcode 2, 40 bytes). */
function requestDeviceRecord(token: number, adapterId = 2, deviceId = 3): number[] {
  const out: number[] = []
  pushU16(out, OP_REQUEST_DEVICE)
  pushU16(out, 0)
  pushU32(out, 40)
  pushU32(out, deviceId)
  pushU32(out, 1)
  pushU32(out, token)
  pushU32(out, 0)
  pushU32(out, adapterId)
  pushU32(out, 1)
  pushU32(out, 0)
  pushU32(out, 0)
  return out
}

/** Encode `device.push_error_scope` (24 bytes) + `device.pop_error_scope` (24 bytes). */
function errorScopePair(token: number, deviceId = 3): number[] {
  const out: number[] = []
  pushU16(out, OP_PUSH_ERROR_SCOPE)
  pushU16(out, 0)
  pushU32(out, 24)
  pushU32(out, deviceId)
  pushU32(out, 1)
  pushU32(out, 1)
  pushU32(out, 0)
  pushU16(out, OP_POP_ERROR_SCOPE)
  pushU16(out, 0)
  pushU32(out, 24)
  pushU32(out, token)
  pushU32(out, 0)
  pushU32(out, deviceId)
  pushU32(out, 1)
  return out
}

interface ThreadedWatOptions {
  readonly initialPages?: number
  readonly maxPages?: number
  readonly gpuImports?: boolean
  readonly execImport?: boolean
  readonly dataSegments?: string
  readonly startBody: string
  readonly threadBody: string
}

function compileThreadedWat(options: ThreadedWatOptions): Uint8Array<ArrayBuffer> {
  const initial = options.initialPages ?? 2
  const maximum = options.maxPages ?? 512
  const gpuImports =
    options.gpuImports !== false
      ? `
    (import "runtime_gpu" "open" (func $gpu_open (param i32 i32) (result i32)))
    (import "runtime_gpu" "append" (func $gpu_append (param i32 i32 i32) (result i32)))
    (import "runtime_gpu" "completions" (func $gpu_completions (param i32 i32 i32 i64 i32) (result i32)))
    (import "runtime_gpu" "payload" (func $gpu_payload (param i32 i32 i32 i32) (result i32)))
    (import "runtime_gpu" "close" (func $gpu_close (param i32) (result i32)))`
      : ""
  const execImport = options.execImport
    ? `
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (import "runtime_fs" "cwd_route" (func (result i32)))`
    : ""
  const wat = compiler.parseWat(
    "threaded-gpu.wat",
    `(module
      (import "env" "memory" (memory ${initial} ${maximum} shared))
      (import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "sched_yield" (func $yield (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      ${gpuImports}
      ${execImport}
      ${options.dataSegments ?? ""}
      (func $spin_eq (param $addr i32) (param $expected i32)
        (block $done
          (loop $wait
            (br_if $done (i32.eq (i32.atomic.load (local.get $addr)) (local.get $expected)))
            (drop (call $yield))
            (br $wait))))
      (func (export "_start")
        ${options.startBody})
      (func (export "wasi_thread_start") (param $tid i32) (param $arg i32)
        ${options.threadBody}))`,
    { threads: true },
  )
  try {
    return new Uint8Array(wat.toBinary({}).buffer)
  } finally {
    wat.destroy()
  }
}

async function setupThreadedGpuRuntime(options?: {
  readonly budgetBytes?: number
  readonly loadGpu?: () => Promise<typeof gpu>
  readonly preview1?: () => Worker
}) {
  mockDomEnvironment(cleanups)
  const target = createMockGpuRoot()
  const events: string[] = []
  let gpuLoaded = false
  const loadGpu = async () => {
    gpuLoaded = true
    return options?.loadGpu ? options.loadGpu() : gpu
  }
  const worker = createInProcessDisplayWorker({ root: target.root, loadGpu }, events)
  const runtime = createRuntime({
    sharedMemory:
      options?.budgetBytes !== undefined
        ? declareSharedMemoryPlatform({
            kind: "bounded",
            budgetBytes: bytes(options.budgetBytes),
            counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
          })
        : declareSharedMemoryPlatform({ kind: "unbounded" }),
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      preview1: options?.preview1 ?? new URL("../browser/preview1-worker.ts", import.meta.url),
      display: () => worker.worker,
    },
    filesystem: { storage: "memory" },
  })
  cleanups.push(() => runtime.dispose())
  await runtime.filesystem.mkdirp("/bin")
  const display = await runtime.display()
  const clients: DisplayGpuClient[] = []
  const graphics = display.createGraphicsSession((client) => clients.push(client))
  const install = (path: string, wasm: Uint8Array) =>
    runtime.filesystem.writeFile(path, wasm, { mode: 0o755 })
  return {
    runtime,
    display,
    graphics,
    worker,
    target,
    events,
    clients,
    install,
    gpuLoaded: () => gpuLoaded,
  }
}

describe("Multi-threaded GPU attachment & admission", () => {
  test("preview1 ABI admits threaded GPU modules while refusing private commands", () => {
    const wasm = compileThreadedWat({
      maxPages: 1024,
      startBody: "",
      threadBody: "",
    })
    expect(inspectDefaultLauncherAbi(wasm, { rewritten: false })).toEqual({ valid: true })
    expect(inspectDefaultLauncherAbi(wasm, { rewritten: false, privateCommand: true })).toEqual({
      valid: false,
      reason: "stock commands require private, defined memory",
    })
  })

  test("threaded GPU module without active graphics session runs and never starts the display", async () => {
    const { runtime, install, worker, gpuLoaded } = await setupThreadedGpuRuntime()
    const noDevice = `(if (i32.ne (call $gpu_open (i32.const 0) (i32.const 16)) (i32.const ${-ENODEV})) (then unreachable))`
    const wasm = compileThreadedWat({
      startBody: `${noDevice}
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))`,
      threadBody: `${noDevice} (i32.atomic.store (i32.const 0) (i32.const 1))`,
    })
    await install("/bin/tg-no-session", wasm)
    const result = await runtime.spawn("/bin/tg-no-session", []).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(worker.service()).toBeUndefined()
    expect(gpuLoaded()).toBe(false)
  })

  test("real VFS launch: unchanged 32 MiB default, >32 MiB opted-in growth, and bounded-ledger refusal", async () => {
    const { runtime, graphics, install, worker } = await setupThreadedGpuRuntime({
      budgetBytes: 3 * 1024 ** 3,
    })
    const adapterCmd = encodeCommandHex(requestAdapterRecord(1))

    // 1. Default 32 MiB threaded artifact charges 32 MiB.
    const default32 = compileThreadedWat({
      initialPages: 2,
      maxPages: 512,
      startBody: `(if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))`,
      threadBody: `(i32.atomic.store (i32.const 0) (i32.const 1))`,
    })
    await install("/bin/default-32", default32)
    const res32 = await runtime.spawn("/bin/default-32", [], { graphics }).result
    expect(res32.exit).toMatchObject({ kind: "exited", code: 0 })
    const guest32 = runtime.sharedMemory.snapshot().sharedGuests.at(-1)
    expect(guest32?.actualMaximumPages).toBe(pages(512))
    expect(guest32?.chargedBytes).toBe(512 * PAGE_BYTES)

    // 2. Opted-in 64 MiB threaded GPU module grows past 32 MiB and completes a GPU round-trip.
    const opted64 = compileThreadedWat({
      initialPages: 2,
      maxPages: 1024,
      dataSegments: `(data (i32.const 512) "${adapterCmd}")`,
      startBody: `
        (if (i32.lt_s (memory.grow (i32.const 600)) (i32.const 0)) (then unreachable))
        (i32.atomic.store (i32.const 35000000) (i32.const 42))
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))
        (if (i32.ne (i32.atomic.load (i32.const 35000000)) (i32.const 99)) (then unreachable))`,
      threadBody: `
        (if (i32.ne (i32.atomic.load (i32.const 35000000)) (i32.const 42)) (then unreachable))
        (i32.atomic.store (i32.const 35000000) (i32.const 99))
        (if (call $gpu_open (i32.const 0) (i32.const 16)) (then unreachable))
        (if (call $gpu_append (i32.load (i32.const 16)) (i32.const 512) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.load (i32.const 16)) (i32.const 1024) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        (if (i32.ne (i32.load16_u (i32.const 1024)) (i32.const ${REPLY_KIND_ADAPTER})) (then unreachable))
        (if (call $gpu_close (i32.load (i32.const 16))) (then unreachable))
        (i32.atomic.store (i32.const 0) (i32.const 1))`,
    })
    await install("/bin/gpu-64", opted64)
    const res64 = await runtime.spawn("/bin/gpu-64", [], { graphics }).result
    expect(res64.exit).toMatchObject({ kind: "exited", code: 0 })
    const guest64 = runtime.sharedMemory.snapshot().sharedGuests.at(-1)
    expect(guest64?.actualMaximumPages).toBe(pages(1024))
    expect(guest64?.chargedBytes).toBe(1024 * PAGE_BYTES)
    expect(worker.service()!.snapshot().connections).toBe(0)

    // 3. Bounded-ledger refusal when platform budget leaves room for runtime startup but not a 64 MiB guest + GPU backing.
    await runtime.dispose()
    // Finished programs' memories are collectable. One collected later would make room again.
    const collected = await collectGarbage(
      () => runtime.sharedMemory.snapshot().sharedGuests.length === 0,
    )
    expect(collected).toBe(true)
    const priorReserved = runtime.sharedMemory.snapshot().reservedBytes
    const tight = await setupThreadedGpuRuntime({
      budgetBytes: priorReserved + 32 * 1024 * 1024,
    })
    await tight.install("/bin/gpu-64", opted64)
    const beforeGuests = new Set(
      tight.runtime.sharedMemory.snapshot().sharedGuests.map(({ id }) => id),
    )
    const beforeArenas = tight.runtime.sharedMemory
      .snapshot()
      .holders.filter((holder) => holder.declaredBytes === gpuPayloadLayout.byteLength).length
    const refused = await tight.runtime.spawn("/bin/gpu-64", [], { graphics: tight.graphics })
      .result
    expect(refused.exit).toMatchObject({ kind: "start-failed", error: "ENOMEM" })
    expect(tight.worker.service()).toBeUndefined()
    const afterTight = tight.runtime.sharedMemory.snapshot()
    expect(afterTight.sharedGuests.filter(({ id }) => !beforeGuests.has(id))).toEqual([])
    expect(
      afterTight.holders.filter((holder) => holder.declaredBytes === gpuPayloadLayout.byteLength)
        .length,
    ).toBe(beforeArenas)
  })

  test("sibling already executing Wasm uses pre-shared connection immediately after main opens", async () => {
    const { runtime, graphics, install, worker } = await setupThreadedGpuRuntime()
    const adapterCmd = encodeCommandHex(requestAdapterRecord(1))
    const wasm = compileThreadedWat({
      dataSegments: `(data (i32.const 512) "${adapterCmd}")`,
      startBody: `
        ;; Spawn sibling BEFORE main calls open().
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        ;; Wait until sibling is executing Wasm.
        (call $spin_eq (i32.const 0) (i32.const 1))
        ;; Main opens connection 1 and signals sibling.
        (if (call $gpu_open (i32.const 0) (i32.const 16)) (then unreachable))
        (if (i32.ne (i32.load (i32.const 16)) (i32.const 1)) (then unreachable))
        (i32.atomic.store (i32.const 4) (i32.const 1))
        ;; Wait until sibling finished append + completions + close(1).
        (call $spin_eq (i32.const 8) (i32.const 1))
        ;; Verify stale append(1) and reopen() both return -EPIPE.
        (if (i32.ne (call $gpu_append (i32.const 1) (i32.const 512) (i32.const 40)) (i32.const ${-EPIPE})) (then unreachable))
        (if (i32.ne (call $gpu_open (i32.const 0) (i32.const 24)) (i32.const ${-EPIPE})) (then unreachable))`,
      threadBody: `
        (i32.atomic.store (i32.const 0) (i32.const 1))
        (call $spin_eq (i32.const 4) (i32.const 1))
        ;; Sibling never calls open(): uses id=1 directly against pre-shared SABs.
        (if (call $gpu_append (i32.const 1) (i32.const 512) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 1024) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        (if (i32.ne (i32.load16_u (i32.const 1024)) (i32.const ${REPLY_KIND_ADAPTER})) (then unreachable))
        (if (call $gpu_close (i32.const 1)) (then unreachable))
        (i32.atomic.store (i32.const 8) (i32.const 1))`,
    })
    await install("/bin/sibling-after-open", wasm)
    const result = await runtime.spawn("/bin/sibling-after-open", [], { graphics }).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(worker.service()!.snapshot().connections).toBe(0)
  })

  test("opening sibling returns normally and second sibling fails startup while main keeps rendering on the shared connection", async () => {
    let preview1Starts = 0
    const preview1Url = new URL("../browser/preview1-worker.ts", import.meta.url)
    const { runtime, graphics, install, worker } = await setupThreadedGpuRuntime({
      preview1: () => {
        preview1Starts += 1
        // 1 = main, 2 = opening sibling; fail any subsequent sibling/spare Worker construction.
        if (preview1Starts >= 3) throw new Error("simulated second sibling startup failure")
        return new Worker(preview1Url, { type: "module" })
      },
    })
    const adapterCmd = encodeCommandHex(requestAdapterRecord(1))
    const deviceCmd = encodeCommandHex(requestDeviceRecord(2))
    const wasm = compileThreadedWat({
      dataSegments: `
        (data (i32.const 512) "${adapterCmd}")
        (data (i32.const 640) "${deviceCmd}")`,
      startBody: `
        (local $i i32)
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))
        ;; Give the opening sibling time to return & detach on the page before rendering.
        (loop $pause
          (drop (call $yield))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $pause (i32.lt_u (local.get $i) (i32.const 50))))
        ;; Second sibling fails startup; main must observe negative error and keep rendering.
        (if (i32.ge_s (call $thread_spawn (i32.const 2)) (i32.const 0)) (then unreachable))
        (if (call $gpu_append (i32.const 1) (i32.const 512) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 1024) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        (if (i32.ne (i32.load16_u (i32.const 1024)) (i32.const ${REPLY_KIND_ADAPTER})) (then unreachable))
        (if (call $gpu_append (i32.const 1) (i32.const 640) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 1024) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        (if (i32.ne (i32.load16_u (i32.const 1024)) (i32.const ${REPLY_KIND_DEVICE})) (then unreachable))
        (if (call $gpu_close (i32.const 1)) (then unreachable))`,
      threadBody: `
        (if (call $gpu_open (i32.const 0) (i32.const 16)) (then unreachable))
        (i32.atomic.store (i32.const 0) (i32.const 1))`,
    })
    await install("/bin/sibling-opener", wasm)
    const result = await runtime.spawn("/bin/sibling-opener", [], { graphics }).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(worker.service()!.snapshot().connections).toBe(0)
    expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
  })

  test("simultaneous open() admits exactly one winner and returns -EMFILE to the contender", async () => {
    const { runtime, graphics, install, worker } = await setupThreadedGpuRuntime()
    const wasm = compileThreadedWat({
      startBody: `
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))
        (i32.atomic.store (i32.const 4) (i32.const 1))
        (i32.atomic.store (i32.const 8) (call $gpu_open (i32.const 0) (i32.const 16)))
        (call $spin_eq (i32.const 12) (i32.const 1))
        ;; Exactly one 0 and one -EMFILE.
        (if (i32.ne
          (i32.add (i32.atomic.load (i32.const 8)) (i32.atomic.load (i32.const 20)))
          (i32.const ${-EMFILE}))
          (then unreachable))
        (if (i32.ne (call $gpu_close (i32.const 1)) (i32.const 0)) (then unreachable))
        (if (i32.ne (call $gpu_close (i32.const 1)) (i32.const 0)) (then unreachable))
        (if (i32.ne (call $gpu_close (i32.const 2)) (i32.const ${-EBADF})) (then unreachable))
        (if (i32.ne (call $gpu_open (i32.const 0) (i32.const 24)) (i32.const ${-EPIPE})) (then unreachable))`,
      threadBody: `
        (i32.atomic.store (i32.const 0) (i32.const 1))
        (call $spin_eq (i32.const 4) (i32.const 1))
        (i32.atomic.store (i32.const 20) (call $gpu_open (i32.const 0) (i32.const 28)))
        (i32.atomic.store (i32.const 12) (i32.const 1))`,
    })
    await install("/bin/race-open", wasm)
    const result = await runtime.spawn("/bin/race-open", [], { graphics }).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(worker.service()!.snapshot().connections).toBe(0)
  })

  test("revoking graphics session mid-open wakes threaded waiter with -EPIPE and leaks nothing", async () => {
    const started = Promise.withResolvers<void>()
    const loading = Promise.withResolvers<typeof gpu>()
    const { runtime, graphics, install, clients, worker } = await setupThreadedGpuRuntime({
      loadGpu: () => {
        started.resolve()
        return loading.promise
      },
    })
    const wasm = compileThreadedWat({
      startBody: `
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))
        (if (i32.ne (i32.atomic.load (i32.const 4)) (i32.const ${-EPIPE})) (then unreachable))`,
      threadBody: `
        (i32.atomic.store (i32.const 4) (call $gpu_open (i32.const 0) (i32.const 16)))
        (i32.atomic.store (i32.const 0) (i32.const 1))`,
    })
    await install("/bin/revoke-mid-open", wasm)
    const running = runtime.spawn("/bin/revoke-mid-open", [], { graphics })
    await Promise.race([
      started.promise,
      running.result.then((res) => {
        throw new Error(`Exited before open started: ${JSON.stringify(res)}`)
      }),
    ])
    graphics.revoke()
    loading.resolve(gpu)
    const result = await running.result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(clients).toHaveLength(0)
    expect(worker.service()!.snapshot().connections).toBe(0)
  })

  test("a stack that ends in one thread's open ends the program, its waiting thread and the connection", async () => {
    const { runtime, graphics, install, worker, gpuLoaded } = await setupThreadedGpuRuntime({
      preview1: () =>
        new Worker(new URL("./fixtures/gpu/open-overflow-worker.ts", import.meta.url), {
          type: "module",
        }),
    })
    const wasm = compileThreadedWat({
      startBody: `
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        ;; Wait for the sibling's open without a timeout.
        (drop (memory.atomic.wait32 (i32.const 0) (i32.const 0) (i64.const -1)))`,
      threadBody: `
        (drop (call $gpu_open (i32.const 0) (i32.const 16)))
        (i32.atomic.store (i32.const 0) (i32.const 1))
        (drop (memory.atomic.notify (i32.const 0) (i32.const 1)))`,
    })
    await install("/bin/open-overflow", wasm)
    const { exit } = await runtime.spawn("/bin/open-overflow", [], { graphics }).result
    expect(exit).toMatchObject({ kind: "signaled", code: Signal.SIGSEGV })
    expect(gpuLoaded()).toBe(true)
    expect(worker.service()!.snapshot()).toMatchObject({ connections: 0, gpuBindings: 0 })
  })

  test("reader exclusion returns -EBUSY to contender while sleeping reader receives reply, and drains queued replies under guard on close", async () => {
    const { runtime, graphics, install, worker } = await setupThreadedGpuRuntime()
    const adapterCmd = encodeCommandHex(requestAdapterRecord(1))
    const deviceCmd = encodeCommandHex(requestDeviceRecord(2))
    const scope3 = encodeCommandHex(errorScopePair(3))
    const scope4 = encodeCommandHex(errorScopePair(4))
    const wasm = compileThreadedWat({
      dataSegments: `
        (data (i32.const 512) "${adapterCmd}")
        (data (i32.const 640) "${deviceCmd}")
        (data (i32.const 768) "${scope3}")
        (data (i32.const 896) "${scope4}")`,
      startBody: `
        (if (call $gpu_open (i32.const 0) (i32.const 16)) (then unreachable))
        (if (call $gpu_append (i32.const 1) (i32.const 512) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        (if (call $gpu_append (i32.const 1) (i32.const 640) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        ;; Spawn sleeping reader thread.
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))
        ;; Spin until contending completions() observes -EBUSY (proving reader entered the guard).
        (block $got_busy
          (loop $try_busy
            (br_if $got_busy
              (i32.eq
                (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 256) (i64.const 0) (i32.const 24))
                (i32.const ${-EBUSY})))
            (drop (call $yield))
            (br $try_busy)))
        ;; Now publish scope3 so the sleeping reader wakes and receives it cleanly.
        (if (call $gpu_append (i32.const 1) (i32.const 768) (i32.const 48)) (then unreachable))
        (call $spin_eq (i32.const 4) (i32.const 1))
        (if (i32.ne (i32.atomic.load (i32.const 8)) (i32.const ${REPLY_KIND_ERROR_SCOPE})) (then unreachable))
        ;; Queue scope4, wait briefly for host to enqueue it, then close and drain under the guard.
        (if (call $gpu_append (i32.const 1) (i32.const 896) (i32.const 48)) (then unreachable))
        (if (call $gpu_close (i32.const 1)) (then unreachable))
        ;; Terminal drain eventually returns -EPIPE without corrupting TAIL.
        (block $drained
          (loop $drain
            (br_if $drained
              (i32.eq
                (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 256) (i64.const 0) (i32.const 24))
                (i32.const ${-EPIPE})))
            (br $drain)))`,
      threadBody: `
        (local $rc i32)
        (i32.atomic.store (i32.const 0) (i32.const 1))
        (loop $enter
          (local.set $rc (call $gpu_completions (i32.const 1) (i32.const 3072) (i32.const 256) (i64.const -1) (i32.const 28)))
          (if (i32.eq (local.get $rc) (i32.const ${-EBUSY}))
            (then (drop (call $yield)) (br $enter))))
        (if (local.get $rc) (then unreachable))
        (i32.atomic.store (i32.const 8) (i32.load16_u (i32.const 3072)))
        (i32.atomic.store (i32.const 4) (i32.const 1))`,
    })
    await install("/bin/reader-exclusion", wasm)
    const result = await runtime.spawn("/bin/reader-exclusion", [], { graphics }).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(worker.service()!.snapshot().connections).toBe(0)
  })

  test("reader exclusion is never bypassed on a terminal ring with queued replies", () => {
    const channel = new MessageChannel()
    cleanups.push(() => {
      channel.port1.close()
      channel.port2.close()
    })
    const revocation = new SharedArrayBuffer(64)
    const control = new SharedArrayBuffer(OPEN_CONTROL_BYTES)
    const commands = new SharedArrayBuffer(COMMAND_BYTES + RECORD_RING_HEADER_BYTES)
    const replies = new SharedArrayBuffer(COMPLETION_BYTES + RECORD_RING_HEADER_BYTES)
    const arena = new SharedArrayBuffer(gpuPayloadLayout.byteLength)
    const readerControl = new SharedArrayBuffer(READER_CONTROL_BYTES)

    // Pre-mark connection open and enqueue one closed completion record, then terminate reply ring.
    const ctrl = new Int32Array(control)
    Atomics.store(ctrl, OpenControl.status, OpenStatus.open)
    Atomics.store(ctrl, OpenControl.claim, OpenClaim.open)
    const replyRing = new RecordRing(replies, GPU_COMPLETION_HEADER_BYTES)
    const writerResult = replyRing.tryAcquireWriter()
    if (writerResult.kind !== "acquired") throw new Error("expected writer")
    const closedRecord = new Uint8Array(24)
    const view = new DataView(closedRecord.buffer)
    view.setUint16(0, REPLY_KIND_CLOSED, true)
    view.setUint32(4, 24, true)
    view.setUint32(16, GPU_TERMINAL.closed, true)
    expect(writerResult.writer.tryWrite(closedRecord).kind).toBe("written")
    writerResult.writer.release()
    replyRing.terminate(GPU_TERMINAL.closed)

    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 })
    const guest = createGraphicsGuest(
      {
        port: channel.port2,
        gpu: true,
        primary: true,
        revocation,
        surfaces: [],
        commandBytes: COMMAND_BYTES,
        completionBytes: COMPLETION_BYTES,
        shared: {
          id: SHARED_GRAPHICS_CONNECTION_ID,
          control,
          commands,
          replies,
          arena,
          readerControl,
        },
      },
      () => memory,
      () => {},
    )
    const gpuImports = guest.imports.runtime_gpu as {
      completions: (id: number, ptr: number, len: number, ns: bigint, written: number) => number
    }
    const readerView = new Int32Array(readerControl)
    // Simulate another thread holding READER lock while ring is terminal with queued replies.
    Atomics.store(readerView, ReaderControl.lock, ReaderLock.held)
    expect(gpuImports.completions(1, 64, 128, 0n, 0)).toBe(-EBUSY)

    // Once released, the next reader drains the queued closed record and then observes -EPIPE.
    Atomics.store(readerView, ReaderControl.lock, ReaderLock.free)
    expect(gpuImports.completions(1, 64, 128, 0n, 0)).toBe(0)
    expect(new DataView(memory.buffer).getUint32(0, true)).toBe(24)
    expect(gpuImports.completions(1, 64, 128, 0n, 0)).toBe(-EPIPE)
    expect(Atomics.load(readerView, ReaderControl.lock)).toBe(ReaderLock.free)
    guest.detach()
  })

  test("abrupt process stop while holding READER or WRITER terminates cleanly with zero leaked handles or credit", async () => {
    const { runtime, graphics, install, worker } = await setupThreadedGpuRuntime()
    const adapterCmd = encodeCommandHex(requestAdapterRecord(1))
    const readyData = "READY\\0a"
    const wasm = compileThreadedWat({
      dataSegments: `
        (data (i32.const 512) "${adapterCmd}")
        (data (i32.const 600) "${readyData}")`,
      startBody: `
        (if (call $gpu_open (i32.const 0) (i32.const 16)) (then unreachable))
        (if (call $gpu_append (i32.const 1) (i32.const 512) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))
        ;; Write READY to stdout once sibling is entering blocking completions().
        (i32.store (i32.const 64) (i32.const 600))
        (i32.store (i32.const 68) (i32.const 6))
        (drop (call $fd_write (i32.const 1) (i32.const 64) (i32.const 1) (i32.const 72)))
        (call $spin_eq (i32.const 4) (i32.const 1))`,
      threadBody: `
        (i32.atomic.store (i32.const 0) (i32.const 1))
        (drop (call $gpu_completions (i32.const 1) (i32.const 3072) (i32.const 256) (i64.const -1) (i32.const 28)))`,
    })
    await install("/bin/pause-reader", wasm)
    const ready = Promise.withResolvers<void>()
    const running = runtime.spawn("/bin/pause-reader", [], {
      graphics,
      stdout: {
        onChunk: () => {
          ready.resolve()
          return undefined
        },
      },
    })
    await Promise.race([
      ready.promise,
      running.result.then((res) => {
        throw new Error(`Exited before READY: ${JSON.stringify(res)}`)
      }),
    ])
    await running.signal(Signal.SIGINT)
    const exited = await running.result
    expect(exited.exit?.kind).toBe("signaled")
    expect(worker.service()!.snapshot()).toMatchObject({ connections: 0, gpuBindings: 0 })

    // Also verify ring termination never blocks when WRITER lock is held by a stopped thread.
    const ringBacking = new SharedArrayBuffer(COMMAND_BYTES + RECORD_RING_HEADER_BYTES)
    const ring = new RecordRing(ringBacking, GPU_COMMAND_HEADER_BYTES)
    const acquired = ring.tryAcquireWriter()
    expect(acquired.kind).toBe("acquired")
    // Deliberately never release WRITER; terminate() must succeed immediately.
    expect(ring.terminate(GPU_TERMINAL.revoked)).toEqual({
      kind: "terminal",
      reason: GPU_TERMINAL.revoked,
    })
  })

  test("exec from a threaded GPU process retires the outgoing grant and admits a fresh successor", async () => {
    const { runtime, graphics, install, worker, events } = await setupThreadedGpuRuntime()
    const adapterCmd = encodeCommandHex(requestAdapterRecord(1))
    const execReq = JSON.stringify({
      executable: "/bin/successor",
      argv: ["/bin/successor"],
      cwd: "/",
      env: {},
      fds: [],
    })
    const first = compileThreadedWat({
      execImport: true,
      dataSegments: `
        (data (i32.const 512) "${adapterCmd}")
        (data (i32.const 1024) "${execReq.replaceAll('"', '\\"')}")`,
      startBody: `
        (if (call $gpu_open (i32.const 0) (i32.const 16)) (then unreachable))
        (if (call $gpu_append (i32.const 1) (i32.const 512) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))
        (drop (call $exec (i32.const 1024) (i32.const ${execReq.length})))
        unreachable`,
      threadBody: `
        (i32.atomic.store (i32.const 0) (i32.const 1))
        (drop (call $gpu_completions (i32.const 1) (i32.const 3072) (i32.const 256) (i64.const -1) (i32.const 28)))`,
    })
    const successor = compileThreadedWat({
      dataSegments: `(data (i32.const 512) "${adapterCmd}")`,
      startBody: `
        (if (call $gpu_open (i32.const 0) (i32.const 16)) (then unreachable))
        (if (call $gpu_append (i32.const 1) (i32.const 512) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        (if (call $gpu_close (i32.const 1)) (then unreachable))`,
      threadBody: "",
    })
    await install("/bin/first-exec", first)
    await install("/bin/successor", successor)
    const result = await runtime.spawn("/bin/first-exec", [], { graphics }).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(events.filter((event) => event === "req:open")).toHaveLength(2)
    expect(events).toContain("reply:retired")
    expect(worker.service()!.snapshot().connections).toBe(0)
  })

  test("cross-thread handoff and concurrent appends/waits complete without deadlock or wire corruption", async () => {
    const { runtime, graphics, install, worker } = await setupThreadedGpuRuntime()
    const adapterCmd = encodeCommandHex(requestAdapterRecord(1))
    const deviceCmd = encodeCommandHex(requestDeviceRecord(2))
    const scope3 = encodeCommandHex(errorScopePair(3))
    const scope4 = encodeCommandHex(errorScopePair(4))
    const scope5 = encodeCommandHex(errorScopePair(5))
    const scope6 = encodeCommandHex(errorScopePair(6))
    // Use a simple spinlock at address 128 to order strictly increasing wire tokens across two siblings.
    const wasm = compileThreadedWat({
      dataSegments: `
        (data (i32.const 512) "${adapterCmd}")
        (data (i32.const 640) "${deviceCmd}")
        (data (i32.const 768) "${scope3}")
        (data (i32.const 832) "${scope4}")
        (data (i32.const 896) "${scope5}")
        (data (i32.const 960) "${scope6}")`,
      startBody: `
        (local $seen i32)
        (local $off i32)
        (local $total i32)
        (if (call $gpu_open (i32.const 0) (i32.const 16)) (then unreachable))
        (if (call $gpu_append (i32.const 1) (i32.const 512) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        (if (call $gpu_append (i32.const 1) (i32.const 640) (i32.const 40)) (then unreachable))
        (if (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 256) (i64.const -1) (i32.const 20)) (then unreachable))
        ;; Handoff device handle to two siblings that submit scopes in strict token order across threads.
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (if (i32.lt_s (call $thread_spawn (i32.const 2)) (i32.const 0)) (then unreachable))
        (loop $drain
          (if (call $gpu_completions (i32.const 1) (i32.const 2048) (i32.const 1024) (i64.const -1) (i32.const 20)) (then unreachable))
          (local.set $total (i32.load (i32.const 20)))
          (local.set $off (i32.const 0))
          (block $batch_done
            (loop $batch
              (br_if $batch_done (i32.ge_u (local.get $off) (local.get $total)))
              (if (i32.eq (i32.load16_u (i32.add (i32.const 2048) (local.get $off))) (i32.const ${REPLY_KIND_ERROR_SCOPE}))
                (then (local.set $seen (i32.add (local.get $seen) (i32.const 1)))))
              (local.set $off (i32.add (local.get $off) (i32.load (i32.add (i32.const 2052) (local.get $off)))))
              (br $batch)))
          (br_if $drain (i32.lt_u (local.get $seen) (i32.const 4))))
        (call $spin_eq (i32.const 4) (i32.const 2))
        (if (call $gpu_close (i32.const 1)) (then unreachable))`,
      threadBody: `
        (if (i32.eq (local.get $arg) (i32.const 1))
          (then
            (if (call $gpu_append (i32.const 1) (i32.const 768) (i32.const 48)) (then unreachable))
            (i32.atomic.store (i32.const 0) (i32.const 1))
            (call $spin_eq (i32.const 0) (i32.const 2))
            (if (call $gpu_append (i32.const 1) (i32.const 896) (i32.const 48)) (then unreachable))
            (i32.atomic.store (i32.const 0) (i32.const 3)))
          (else
            (call $spin_eq (i32.const 0) (i32.const 1))
            (if (call $gpu_append (i32.const 1) (i32.const 832) (i32.const 48)) (then unreachable))
            (i32.atomic.store (i32.const 0) (i32.const 2))
            (call $spin_eq (i32.const 0) (i32.const 3))
            (if (call $gpu_append (i32.const 1) (i32.const 960) (i32.const 48)) (then unreachable))))
        (drop (i32.atomic.rmw.add (i32.const 4) (i32.const 1)))`,
    })
    await install("/bin/cross-thread-handoff", wasm)
    const result = await runtime.spawn("/bin/cross-thread-handoff", [], { graphics }).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(worker.service()!.snapshot().connections).toBe(0)
  })

  test("threaded non-GPU command allocates 0 GPU SABs and never imports browser/gpu/service.js", async () => {
    const { runtime, graphics, install, worker, gpuLoaded } = await setupThreadedGpuRuntime({
      budgetBytes: 3 * 1024 ** 3,
    })
    const nonGpu = compileThreadedWat({
      gpuImports: false,
      startBody: `
        (if (i32.lt_s (call $thread_spawn (i32.const 1)) (i32.const 0)) (then unreachable))
        (call $spin_eq (i32.const 0) (i32.const 1))`,
      threadBody: `(i32.atomic.store (i32.const 0) (i32.const 1))`,
    })
    await install("/bin/threaded-non-gpu", nonGpu)
    const result = await runtime.spawn("/bin/threaded-non-gpu", [], { graphics }).result
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(worker.service()).toBeUndefined()
    expect(gpuLoaded()).toBe(false)
    const holders = runtime.sharedMemory.snapshot().holders
    const arenaHolders = holders.filter(
      (holder) => holder.declaredBytes === gpuPayloadLayout.byteLength,
    )
    expect(arenaHolders).toHaveLength(0)
  })

  test("graphicsAttachment epoch lifecycle: per-thread revoke/unposted cleanup, bounded refusal rollback, and unproven stop debt", async () => {
    mockDomEnvironment(cleanups)
    const worker = createInProcessDisplayWorker({ root: createMockGpuRoot().root, gpu })
    const owner = createDisplayOwner(() => {}, {
      commandBytes: COMMAND_BYTES,
      completionBytes: COMPLETION_BYTES,
      worker: () => worker.worker,
    })
    cleanups.push(() => owner.dispose())

    // 1. Bounded-ledger refusal during pre-shared SAB allocation rolls back all partial charges.
    const tinyPlatform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(512 * 1024),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    })
    const tinyLedger = new SharedMemoryLedger(tinyPlatform).openRuntime(tinyPlatform)
    cleanups.push(() => tinyLedger.dispose())
    const refusedGrant = owner.display.grant({ gpu: true, surfaces: [] })
    const refusedProvider = graphicsAttachment(refusedGrant, tinyLedger)
    const refusedEpoch = new ThreadAttachmentEpoch(1, [refusedProvider], () => {})
    expect(() => refusedEpoch.attach({ tid: 1 })).toThrow(SharedMemoryAdmissionError)
    expect(tinyLedger.snapshot().reservedBytes).toBe(0)
    refusedGrant.dispose()
    await refusedGrant.retired()

    // 2. Unposted startup failure releases all 5 SABs synchronously on epoch retirement.
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(32 * 1024 * 1024),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    })
    const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
    cleanups.push(() => reservations.dispose())

    const unpostedGrant = owner.display.grant({ gpu: true, surfaces: [] })
    const unpostedEpoch = new ThreadAttachmentEpoch(
      2,
      [graphicsAttachment(unpostedGrant, reservations)],
      () => {},
    )
    unpostedEpoch.attach({ tid: 1 })
    expect(reservations.snapshot().reservedBytes).toBe(SHARED_GPU_TOTAL_BYTES)
    unpostedEpoch.detach({ tid: 1 }, DetachWitness.UNPOSTED)
    unpostedEpoch.retire()
    expect(reservations.snapshot().reservedBytes).toBe(0)
    unpostedGrant.dispose()
    await unpostedGrant.retired()

    // 3. Sibling revoke + failed sibling startup keeps main's shared backing alive; proven detach + retire frees all 5 SABs.
    const liveGrant = owner.display.grant({ gpu: true, surfaces: [] })
    const liveEpoch = new ThreadAttachmentEpoch(
      3,
      [graphicsAttachment(liveGrant, reservations)],
      () => {},
    )
    const mainConn = liveEpoch.attach({ tid: 1 })[AttachmentName.GRAPHICS] as {
      readonly shared?: { readonly control: SharedArrayBuffer }
      readonly port: MessagePort
    }
    const sib1Conn = liveEpoch.attach({ tid: 2 })[AttachmentName.GRAPHICS] as {
      readonly shared?: { readonly control: SharedArrayBuffer }
      readonly port: MessagePort
    }
    const sib2Conn = liveEpoch.attach({ tid: 3 })[AttachmentName.GRAPHICS] as {
      readonly port: MessagePort
    }
    expect(mainConn.shared).toBeDefined()
    expect(sib1Conn.shared).toBe(mainConn.shared)
    expect(sib1Conn.port).not.toBe(mainConn.port)
    expect(sib2Conn.port).not.toBe(mainConn.port)
    expect(reservations.snapshot().reservedBytes).toBe(SHARED_GPU_TOTAL_BYTES)

    // Sibling 2 fails before posting; sibling 1 returns normally -> shared rings stay live!
    liveEpoch.detach({ tid: 3 }, DetachWitness.UNPOSTED)
    await liveEpoch.revoke({ tid: 2 })
    sib1Conn.port.close()
    liveEpoch.detach({ tid: 2 }, DetachWitness.STOPPED)
    expect(Atomics.load(new Int32Array(mainConn.shared!.control), OpenControl.status)).toBe(
      OpenStatus.pending,
    )
    expect(reservations.snapshot().reservedBytes).toBe(SHARED_GPU_TOTAL_BYTES)

    // Image-wide grant retirement settles before main detaches; close(epoch) then frees all 5 SABs.
    liveGrant.dispose()
    await liveGrant.retired()
    await liveEpoch.revoke({ tid: 1 })
    mainConn.port.close()
    liveEpoch.detach({ tid: 1 }, DetachWitness.STOPPED)
    liveEpoch.retire()
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(reservations.snapshot().debtBytes).toBe(0)

    // 4. Unproven stop on ANY thread keeps all 5 pre-shared SABs permanently charged as Debt.
    const debtGrant = owner.display.grant({ gpu: true, surfaces: [] })
    const debtEpoch = new ThreadAttachmentEpoch(
      4,
      [graphicsAttachment(debtGrant, reservations)],
      () => {},
    )
    const debtMain = debtEpoch.attach({ tid: 1 })[AttachmentName.GRAPHICS] as {
      readonly port: MessagePort
    }
    const debtSib = debtEpoch.attach({ tid: 2 })[AttachmentName.GRAPHICS] as {
      readonly port: MessagePort
    }
    debtSib.port.close()
    debtEpoch.detach({ tid: 2 }, DetachWitness.UNPROVEN)
    expect(debtEpoch.step(AttachmentName.GRAPHICS, 2)).toBe(AttachmentStep.UNPROVEN)
    debtGrant.dispose()
    await debtGrant.retired()
    debtMain.port.close()
    debtEpoch.detach({ tid: 1 }, DetachWitness.STOPPED)
    debtEpoch.retire()
    expect(reservations.snapshot().debtBytes).toBe(SHARED_GPU_TOTAL_BYTES)
  })
})
