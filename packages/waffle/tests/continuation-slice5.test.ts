import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import {
  RestoreLauncher,
  type RestoringWorker,
} from "../browser/process-broker/continuation/launch.js"
import type { ContinuationHooks } from "../browser/process-broker/continuation/hooks.js"
import type { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js"
import { WorkerImage } from "../browser/process-broker/worker-image.js"
import type { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { capture } from "../browser/worker/capture.js"
import { CommandContinuation } from "../browser/worker/continuation.js"
import { ForkError, type LiveBindings, type Runner } from "../browser/worker/continuation-types.js"
import {
  CapturedMemoryKind,
  SPARSE_SNAPSHOT_PAGE_BYTES,
  type CapturedImage,
  type CapturedMemory,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
} from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { restoreCommand } from "../browser/worker/restore.js"
import { processStartRecord } from "../browser/process-start.js"
import { EAGAIN, ENOMEM } from "../core/control/errno.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import { resumeCommand } from "../core/wasi.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { OwnerContinuations, type RestoreImage } from "../proc/owner/continuation/attempt.js"
import { allocateOwnerRequestArea } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType, RestoreStep } from "../proc/owner/message-types.js"
import type { RestoreControlMessage, RestorePayload } from "../proc/owner/service-messages.js"
import { OwnerThreads } from "../proc/owner/threads.js"
import { ProcessError } from "../proc/types.js"
import { releaseDirectoryStampUnit } from "../proc/directory.js"
import {
  continuationBody,
  continuationOwner,
  finish,
  permit,
  reserve,
  result,
} from "./fixtures/continuation-owner.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { makeS2a2OwnerEnv, readAdmission } from "./fixtures/s2a2-harness.js"
import { createKernelEnv } from "./helpers/authority-kernel-env.js"

setDefaultTimeout(TEST_CAP_MS)
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

const ACTIVE_SENTINEL = 0xaa
const CHUNK_1_OFFSET = 1 * SPARSE_SNAPSHOT_PAGE_BYTES
const CHUNK_2_OFFSET = 2 * SPARSE_SNAPSHOT_PAGE_BYTES
const CHUNK_3_OFFSET = 3 * SPARSE_SNAPSHOT_PAGE_BYTES
const CHUNK_15_OFFSET = 15 * SPARSE_SNAPSHOT_PAGE_BYTES
const CHUNK_16_OFFSET = 16 * SPARSE_SNAPSHOT_PAGE_BYTES
const SEGMENT_LENGTH = 64
const SPARSE_TOTAL_CHUNKS = PAGE_BYTES / SPARSE_SNAPSHOT_PAGE_BYTES
const MAX_SPARSE_CHUNKS_ONE_PAGE = 12
const MIN_DENSE_CHUNKS_ONE_PAGE = 13

function activeSegmentBytes(): string {
  return "\\aa".repeat(SEGMENT_LENGTH)
}

async function compileActiveDataModule(): Promise<WebAssembly.Module> {
  const { imports, exports: runner } = ContinuationAbi
  const segment = activeSegmentBytes()
  const bytes = await compileWat(
    "slice5-active-data.wat",
    `(module
      (import "${imports.host_module}" "${imports.fork_resume}" (func $resume (result i32)))
      (import "probe" "after_resume" (func $after_resume))
      (memory (export "memory") 1 4)
      (data (i32.const ${CHUNK_1_OFFSET}) "${segment}")
      (data (i32.const ${CHUNK_2_OFFSET}) "${segment}")
      (data (i32.const ${CHUNK_3_OFFSET}) "${segment}")
      (data (i32.const ${CHUNK_15_OFFSET}) "${segment}")
      (func (export "${runner.state}") (result i32) i32.const 0)
      (func (export "${runner.arena}") (result i32) i32.const 0)
      (func (export "${runner.rewind}") (param i32))
      (func (export "${runner.root}")
        (drop (call $resume))
        (call $after_resume)))`,
  )
  return new WebAssembly.Module(bytes)
}

function seedArena(memory: WebAssembly.Memory, generation = 1): void {
  const { header, chunk, record, static_arena: region } = ContinuationAbi
  const firstChunk = header.bytes
  const capacity = region.bytes - header.bytes
  const top = firstChunk + chunk.bytes + record.trailer_bytes
  const view = new DataView(memory.buffer)
  view.setUint32(header.magic, ContinuationAbi.arena_magic, true)
  view.setUint32(header.abi_revision, ContinuationAbi.abi_revision, true)
  view.setUint32(header.generation, generation, true)
  view.setUint32(header.first_chunk_base, firstChunk, true)
  view.setUint32(header.first_chunk_capacity, capacity, true)
  view.setUint32(header.top, top, true)
  view.setUint32(header.top_chunk_base, firstChunk, true)
  view.setUint32(firstChunk + chunk.capacity, capacity, true)
}

function capturePrivateSnapshot(memory: WebAssembly.Memory, id = 1) {
  let postedMessage: RuntimeWorkerMessage | undefined
  let postedTransfer: Transferable[] | undefined
  let finishErrno = -1
  const live = {
    checkActive: () => {},
    wasi: { state: { rootedSnapshot: true } },
    client: {
      continuationFinish: (_id: number, errno: number) => {
        finishErrno = errno
        return 0
      },
    },
  } as unknown as LiveBindings
  capture(
    { memory, arena: () => 0 } as unknown as Runner,
    id,
    live,
    (message, transfer) => {
      postedMessage = message
      postedTransfer = transfer
    },
    false,
  )
  if (postedMessage?.type !== WorkerMessageType.CAPTURE) {
    throw new Error("expected CAPTURE message")
  }
  return {
    snapshot: postedMessage.snapshot,
    transfer: postedTransfer ?? [],
    finishErrno,
  }
}

async function restoreSnapshot(module: WebAssembly.Module, snapshot: CapturedImage) {
  const control = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const fault = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  Atomics.store(new Int32Array(parkLane), ParkLaneWord.PERMIT, PermitState.GRANTED)
  const posted: RuntimeWorkerMessage[] = []
  let restoredMemory: WebAssembly.Memory | undefined
  let resumed = false
  const command = new CommandContinuation(
    {
      module,
      parkLane,
      processOwner: { fault },
    } as unknown as RuntimeWorkerRequest,
    (message) => posted.push(message),
  )
  const stubWasi = {
    [resumeCommand]: () => {},
    descriptors: { superviseKernelWaits: () => {} },
    state: { opts: { fs: {} } },
  } as never
  const activate = (instance: WebAssembly.Instance) => {
    restoredMemory = instance.exports.memory as WebAssembly.Memory
    command.bind(instance, {
      wasi: stubWasi,
      client: {} as never,
      dispatcher: {} as never,
      imports: {
        probe: {
          after_resume: () => {
            resumed = true
          },
        },
      },
      checkActive: () => {},
    })
  }
  await restoreCommand(command, { control, snapshot }, activate)
  return { memory: restoredMemory, posted, resumed }
}

function assertAllZero(bytes: Uint8Array, start: number, end: number): void {
  for (let offset = start; offset < end; offset++) {
    if (bytes[offset] !== 0) {
      throw new Error(`expected zero at byte ${offset}, saw ${bytes[offset]}`)
    }
  }
}

describe("sparse and dense private continuation snapshots", () => {
  test("sparse round-trip zeroes cleared active data crossing the initial-to-grown boundary (byte 61440)", async () => {
    const module = await compileActiveDataModule()
    const parentInstance = new WebAssembly.Instance(module, {
      [ContinuationAbi.imports.host_module]: { [ContinuationAbi.imports.fork_resume]: () => 0 },
      probe: { after_resume: () => {} },
    })
    const parentMemory = parentInstance.exports.memory as WebAssembly.Memory
    expect(parentMemory.buffer.byteLength).toBe(PAGE_BYTES)
    expect(new Uint8Array(parentMemory.buffer)[CHUNK_15_OFFSET]).toBe(ACTIVE_SENTINEL)

    // Clear all active segments in [4096, 65536), seed valid arena in chunk 0, grow to 2 pages,
    // and write a non-zero marker at chunk 16 (byte 65536).
    new Uint8Array(parentMemory.buffer).fill(0)
    seedArena(parentMemory)
    parentMemory.grow(1)
    const grownMarker = 0x5a
    new Uint8Array(parentMemory.buffer)[CHUNK_16_OFFSET] = grownMarker

    const { snapshot, transfer, finishErrno } = capturePrivateSnapshot(parentMemory, 11)
    expect(finishErrno).toBe(0)
    const captured = snapshot.memory
    expect(captured?.kind).toBe(CapturedMemoryKind.SPARSE)
    if (captured?.kind !== CapturedMemoryKind.SPARSE) throw new Error("expected sparse snapshot")
    expect(captured.totalBytes).toBe(2 * PAGE_BYTES)
    expect(captured.pageBytes).toBe(SPARSE_SNAPSHOT_PAGE_BYTES)
    expect(Array.from(captured.indices)).toEqual([0, 16])
    expect(captured.data.byteLength).toBe(2 * SPARSE_SNAPSHOT_PAGE_BYTES)
    expect(transfer).toEqual([captured.data, captured.indices.buffer])

    const restored = await restoreSnapshot(module, snapshot)
    expect(restored.resumed).toBe(true)
    expect(restored.posted).toEqual([{ type: WorkerMessageType.RESTORE_READY, id: 11 }])
    expect(restored.memory!.buffer.byteLength).toBe(2 * PAGE_BYTES)

    const childBytes = new Uint8Array(restored.memory!.buffer)
    expect(childBytes[CHUNK_15_OFFSET]).toBe(0)
    assertAllZero(childBytes, SPARSE_SNAPSHOT_PAGE_BYTES, PAGE_BYTES)
    expect(childBytes[CHUNK_16_OFFSET]).toBe(grownMarker)
    assertAllZero(childBytes, CHUNK_16_OFFSET + SPARSE_SNAPSHOT_PAGE_BYTES, 2 * PAGE_BYTES)

    // Both underlying buffers are released on the long-lived bootstrap request after install.
    expect(captured.data.byteLength).toBe(0)
    expect(captured.indices.byteLength).toBe(0)
  })

  test("sparse round-trip zeroes cleared active data in an interior hole and at the initial tail", async () => {
    const module = await compileActiveDataModule()
    const parentInstance = new WebAssembly.Instance(module, {
      [ContinuationAbi.imports.host_module]: { [ContinuationAbi.imports.fork_resume]: () => 0 },
      probe: { after_resume: () => {} },
    })
    const parentMemory = parentInstance.exports.memory as WebAssembly.Memory
    const parentBytes = new Uint8Array(parentMemory.buffer)
    parentBytes.fill(0)
    seedArena(parentMemory)
    const keptMarker = 0x33
    parentBytes[CHUNK_3_OFFSET] = keptMarker

    const { snapshot, transfer, finishErrno } = capturePrivateSnapshot(parentMemory, 12)
    expect(finishErrno).toBe(0)
    const captured = snapshot.memory
    if (captured?.kind !== CapturedMemoryKind.SPARSE) throw new Error("expected sparse snapshot")
    expect(captured.totalBytes).toBe(PAGE_BYTES)
    expect(Array.from(captured.indices)).toEqual([0, 3])
    expect(transfer).toEqual([captured.data, captured.indices.buffer])

    const restored = await restoreSnapshot(module, snapshot)
    expect(restored.resumed).toBe(true)
    const childBytes = new Uint8Array(restored.memory!.buffer)
    expect(childBytes.byteLength).toBe(PAGE_BYTES)
    assertAllZero(childBytes, CHUNK_1_OFFSET, CHUNK_3_OFFSET)
    expect(childBytes[CHUNK_3_OFFSET]).toBe(keptMarker)
    assertAllZero(childBytes, CHUNK_3_OFFSET + SPARSE_SNAPSHOT_PAGE_BYTES, PAGE_BYTES)
    expect(captured.data.byteLength).toBe(0)
    expect(captured.indices.byteLength).toBe(0)
  })

  test("75% boundary uses sparse encoding while >75% uses full dense encoding without tail trimming", async () => {
    const module = await compileActiveDataModule()

    const boundaryMemory = new WebAssembly.Memory({ initial: 1, maximum: 4 })
    seedArena(boundaryMemory)
    const boundaryBytes = new Uint8Array(boundaryMemory.buffer)
    for (let page = 1; page < MAX_SPARSE_CHUNKS_ONE_PAGE; page++) {
      boundaryBytes[page * SPARSE_SNAPSHOT_PAGE_BYTES] = page
    }
    const atThreshold = capturePrivateSnapshot(boundaryMemory, 13)
    expect(atThreshold.snapshot.memory?.kind).toBe(CapturedMemoryKind.SPARSE)
    if (atThreshold.snapshot.memory?.kind !== CapturedMemoryKind.SPARSE) {
      throw new Error("expected sparse at 75% threshold")
    }
    expect(atThreshold.snapshot.memory.indices.length).toBe(MAX_SPARSE_CHUNKS_ONE_PAGE)
    expect(atThreshold.transfer).toEqual([
      atThreshold.snapshot.memory.data,
      atThreshold.snapshot.memory.indices.buffer,
    ])

    const denseMemory = new WebAssembly.Memory({ initial: 1, maximum: 4 })
    seedArena(denseMemory)
    const denseBytes = new Uint8Array(denseMemory.buffer)
    for (let page = 1; page < MIN_DENSE_CHUNKS_ONE_PAGE; page++) {
      denseBytes[page * SPARSE_SNAPSHOT_PAGE_BYTES] = page + 1
    }
    // Tail chunks 13..15 remain zero, yet dense mode must transfer full contiguous totalBytes.
    const aboveThreshold = capturePrivateSnapshot(denseMemory, 14)
    const captured = aboveThreshold.snapshot.memory
    expect(captured?.kind).toBe(CapturedMemoryKind.DENSE)
    if (captured?.kind !== CapturedMemoryKind.DENSE) {
      throw new Error("expected dense above 75% threshold")
    }
    expect(captured.totalBytes).toBe(PAGE_BYTES)
    expect(captured.data.byteLength).toBe(PAGE_BYTES)
    expect(aboveThreshold.transfer).toEqual([captured.data])

    const restored = await restoreSnapshot(module, aboveThreshold.snapshot)
    expect(restored.resumed).toBe(true)
    const childBytes = new Uint8Array(restored.memory!.buffer)
    for (let page = 1; page < MIN_DENSE_CHUNKS_ONE_PAGE; page++) {
      expect(childBytes[page * SPARSE_SNAPSHOT_PAGE_BYTES]).toBe(page + 1)
    }
    expect(childBytes[CHUNK_15_OFFSET]).toBe(0)
    assertAllZero(
      childBytes,
      MIN_DENSE_CHUNKS_ONE_PAGE * SPARSE_SNAPSHOT_PAGE_BYTES,
      SPARSE_TOTAL_CHUNKS * SPARSE_SNAPSHOT_PAGE_BYTES,
    )
    expect(captured.data.byteLength).toBe(0)
  })

  test("malformed sparse and dense snapshots fail protocol validation before growing memory", async () => {
    const module = await compileActiveDataModule()
    const baseMemory = new WebAssembly.Memory({ initial: 1, maximum: 4 })
    seedArena(baseMemory)
    const base = capturePrivateSnapshot(baseMemory, 20).snapshot
    const chunkZero = new ArrayBuffer(SPARSE_SNAPSHOT_PAGE_BYTES)
    new Uint8Array(chunkZero).set(new Uint8Array(baseMemory.buffer, 0, SPARSE_SNAPSHOT_PAGE_BYTES))

    const invalidCases: readonly CapturedMemory[] = [
      {
        kind: CapturedMemoryKind.SPARSE,
        totalBytes: PAGE_BYTES,
        pageBytes: SPARSE_SNAPSHOT_PAGE_BYTES * 2,
        indices: Uint32Array.of(0),
        data: chunkZero.slice(0),
      },
      {
        kind: CapturedMemoryKind.SPARSE,
        totalBytes: PAGE_BYTES,
        pageBytes: SPARSE_SNAPSHOT_PAGE_BYTES,
        indices: Uint32Array.of(0, 0),
        data: new ArrayBuffer(2 * SPARSE_SNAPSHOT_PAGE_BYTES),
      },
      {
        kind: CapturedMemoryKind.SPARSE,
        totalBytes: PAGE_BYTES,
        pageBytes: SPARSE_SNAPSHOT_PAGE_BYTES,
        indices: Uint32Array.of(2, 1),
        data: new ArrayBuffer(2 * SPARSE_SNAPSHOT_PAGE_BYTES),
      },
      {
        kind: CapturedMemoryKind.SPARSE,
        totalBytes: PAGE_BYTES,
        pageBytes: SPARSE_SNAPSHOT_PAGE_BYTES,
        indices: Uint32Array.of(SPARSE_TOTAL_CHUNKS),
        data: chunkZero.slice(0),
      },
      {
        kind: CapturedMemoryKind.SPARSE,
        totalBytes: PAGE_BYTES,
        pageBytes: SPARSE_SNAPSHOT_PAGE_BYTES,
        indices: Uint32Array.of(0),
        data: new ArrayBuffer(SPARSE_SNAPSHOT_PAGE_BYTES / 2),
      },
      {
        kind: CapturedMemoryKind.DENSE,
        totalBytes: PAGE_BYTES,
        data: new ArrayBuffer(PAGE_BYTES / 2),
      },
    ]

    for (const memory of invalidCases) {
      const { posted, resumed } = await restoreSnapshot(module, { ...base, memory })
      expect(resumed).toBe(false)
      expect(posted).toEqual([
        {
          type: WorkerMessageType.RESTORE_FAILED,
          id: 20,
          errno: EAGAIN,
          message: expect.stringContaining(ForkError.Protocol),
          marked: false,
        },
      ])
    }
  })

  for (const dense of [false, true]) {
    test(`RestoreLauncher probe and WorkerImage.publish transfer hop work for ${dense ? "dense" : "sparse"} snapshots`, async () => {
      const module = await compileActiveDataModule()
      const memory = new WebAssembly.Memory({ initial: 1, maximum: 4 })
      seedArena(memory)
      if (dense) {
        const bytes = new Uint8Array(memory.buffer)
        for (let page = 1; page < MIN_DENSE_CHUNKS_ONE_PAGE; page++) {
          bytes[page * SPARSE_SNAPSHOT_PAGE_BYTES] = page + 5
        }
      } else {
        memory.grow(1)
        new Uint8Array(memory.buffer)[CHUNK_16_OFFSET] = 0x77
      }
      const { snapshot } = capturePrivateSnapshot(memory, 31)
      const expectedData = snapshot.memory!.data
      const expectedIndicesBuffer =
        snapshot.memory!.kind === CapturedMemoryKind.SPARSE
          ? snapshot.memory!.indices.buffer
          : undefined
      const expectedTransferredBytes =
        snapshot.memory!.kind === CapturedMemoryKind.SPARSE
          ? snapshot.memory!.data.byteLength + snapshot.memory!.indices.byteLength
          : snapshot.memory!.data.byteLength

      const sentControl: RestoreControlMessage[] = []
      const probed: { kind: string; bytes: number; transferredBytes: number }[] = []
      const postedTransfers: Transferable[][] = []
      const postedToWorker = Promise.withResolvers<void>()
      const fakeChannel = new MessageChannel()
      cleanup.push(async () => {
        fakeChannel.port1.close()
        fakeChannel.port2.close()
      })
      const fakeWorker = {
        onmessage: null,
        onerror: null,
        postMessage(_message: unknown, transfer?: Transferable[]) {
          postedTransfers.push(transfer ?? [])
          postedToWorker.resolve()
        },
        terminate() {},
      } as unknown as Worker
      const workerImage = new WorkerImage(
        processStartRecord({
          pid: 2,
          parentPid: 1,
          job: 1,
          generation: 1,
          request: { executable: "/bin/test" } as never,
        }),
        new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT)),
        new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
        undefined,
        { recoverReservations() {}, acknowledgeWorkerStopped() {} },
      )
      const control = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
      const restoringWorker: RestoringWorker = {
        main: { failed: false, workerImage } as unknown as RestoringWorker["main"],
        control,
        construct() {
          workerImage.construct(
            { take: () => fakeWorker } as unknown as ReadyWorkerPool,
            "unused",
            () => ({ controlAllocated() {}, stopped() {}, failed() {} }) as never,
            undefined,
            () => {},
          )
        },
        post(source, events) {
          workerImage.publish(
            {
              module,
              args: [],
              env: {},
              controlGrant: {} as never,
              filesystem: { port: fakeChannel.port1 } as never,
              continuation: { executable: "/bin/test", restore: source },
            },
            undefined,
            undefined,
            events,
          )
        },
        abort: async () => {},
        adopt: () => {
          throw new Error("unused")
        },
      }
      const hooks: ContinuationHooks = {
        snapshot: (_attempt, info) => {
          probed.push({
            kind: info.memory.kind,
            bytes: info.bytes,
            transferredBytes: info.transferredBytes,
          })
        },
      }
      const attempt = {
        root: 1,
        rootPid: 1,
        parentPid: 1,
        pid: 2,
        sourceImage: 10,
        generation: 1,
        id: 31,
        contextKey: 2,
        attachment: false,
      }
      const launcher = new RestoreLauncher({
        images: {
          restoreParent: () => ({ workerImage }) as never,
          reserveRestore: () => {
            throw new Error("unexpected shared reserve")
          },
          prepareRestore: () => restoringWorker,
        },
        receipts: {
          prepareRestore: async () =>
            ({
              transport: {} as never,
              egress: undefined,
              rollback: async () => {},
            }) as unknown as Awaited<ReturnType<SpawnReceipts["prepareRestore"]>>,
        },
        hooks: () => hooks,
        send: (event) => sentControl.push(event),
        report: (error) => {
          throw error
        },
      })

      await launcher.receive({ kind: RestoreStep.BEGIN, attempt })
      expect(sentControl).toEqual([{ kind: RestoreStep.ADMITTED, attempt }])
      await launcher.receive({
        kind: RestoreStep.PREPARE,
        attempt,
        payload: {} as RestorePayload,
      })
      launcher.captured(attempt.sourceImage, snapshot)
      await eventually(() => probed.length, 1)
      await launcher.receive({ kind: RestoreStep.RESTORE, attempt })
      await postedToWorker.promise

      expect(probed).toEqual([
        {
          kind: dense ? CapturedMemoryKind.DENSE : CapturedMemoryKind.SPARSE,
          bytes: dense ? PAGE_BYTES : 2 * PAGE_BYTES,
          transferredBytes: expectedTransferredBytes,
        },
      ])
      expect(postedTransfers).toHaveLength(1)
      expect(postedTransfers[0]).toContain(expectedData)
      if (expectedIndicesBuffer) {
        expect(postedTransfers[0]).toContain(expectedIndicesBuffer)
      }
      expect(postedTransfers[0]).toHaveLength(expectedIndicesBuffer ? 3 : 2)
      await launcher.dispose()
    })
  }
})

function hasImageSettled(
  pages: readonly { readonly type: string; readonly key?: number }[],
  key: number,
): boolean {
  return pages.some((m) => m.type === OwnerPageType.IMAGE_SETTLED && m.key === key)
}

describe("private early PREPARE overlap", () => {
  test("private reserve waits for ADMITTED before returning 0 while overlapping PREPARE", async () => {
    const f = await continuationOwner(cleanup)
    const admittedGate = Promise.withResolvers<void>()
    const prepareGate = Promise.withResolvers<void>()
    cleanup.push(async () => {
      admittedGate.resolve()
      prepareGate.resolve()
    })
    f.hooks.admitted = () => admittedGate.promise
    f.hooks.prepare = () => prepareGate.promise

    const { lane } = f.main
    const id = reserve(lane)
    await eventually(() => f.tickets.length, 1)
    const attempt = f.tickets[0]!

    // Before ADMITTED arrives, reserve stays blocked and PREPARE has not been sent.
    await Promise.resolve()
    await Promise.resolve()
    expect(lane.result(id)).toBeUndefined()
    expect(attempt.transport).toBeUndefined()

    // Releasing ADMITTED lets reserve return 0 immediately while PREPARE stays in flight.
    admittedGate.resolve()
    expect(await result(lane, id)).toBe(0)
    expect(attempt.transport).toBeDefined()
    expect(f.deadlines).toEqual([])

    const finishId = finish(lane, id)
    prepareGate.resolve()
    const ready = await attempt.ready
    ready()
    expect(await result(lane, finishId)).toBe(attempt.reservation.pid)
  })

  test("abort while awaiting ADMITTED settles cleanly without starting PREPARE", async () => {
    const f = await continuationOwner(cleanup)
    const admittedGate = Promise.withResolvers<void>()
    cleanup.push(async () => admittedGate.resolve())
    f.hooks.admitted = () => admittedGate.promise

    const { lane } = f.main
    const id = reserve(lane)
    await eventually(() => f.tickets.length, 1)
    const attempt = f.tickets[0]!
    attempt.fail(new Error("aborted before admitted"))

    expect(await result(lane, id)).toBe(-EAGAIN)
    expect(attempt.transport).toBeUndefined()
    expect(attempt.rollbacks).toHaveLength(1)
    expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
  })

  for (const finishFirst of [false, true]) {
    test(`private convergence succeeds when ${finishFirst ? "FINISH arrives before attach" : "attach completes before FINISH"}`, async () => {
      const f = await continuationOwner(cleanup)
      const prepareGate = Promise.withResolvers<void>()
      cleanup.push(async () => prepareGate.resolve())
      f.hooks.prepare = () => prepareGate.promise

      const { lane } = f.main
      const reserveId = reserve(lane)
      expect(await result(lane, reserveId)).toBe(0)
      const attempt = f.tickets[0]!
      let restoreAuthorized = false
      void attempt.ready.then(() => {
        restoreAuthorized = true
      })

      if (!finishFirst) {
        prepareGate.resolve()
        await Promise.resolve()
        await Promise.resolve()
        expect(restoreAuthorized).toBe(false)
        expect(f.deadlines).toEqual([])
      }

      const finishId = finish(lane, reserveId)
      if (finishFirst) {
        await Promise.resolve()
        await Promise.resolve()
        expect(restoreAuthorized).toBe(false)
        expect(f.deadlines).toEqual([])
        prepareGate.resolve()
      }

      const ready = await attempt.ready
      expect(restoreAuthorized).toBe(true)
      expect(f.deadlines).toHaveLength(1)
      ready()
      expect(await result(lane, finishId)).toBe(attempt.reservation.pid)
      expect(attempt.adoptions).toEqual([attempt.reservation.pid])
    })
  }

  test("duplicate FINISH while private attempt awaits attach is rejected with -EAGAIN", async () => {
    const env = await createKernelEnv()
    cleanup.push(() => env.dispose())
    const { image } = makeS2a2OwnerEnv({ contextKey: 1 })
    env.attachGuest(image.caller)
    const { kernel } = await env.attachAuthority()
    const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
    const threads = new OwnerThreads({
      allocateTaskId: () => image.handle.pid,
      jobStopped: () => false,
    })
    threads.registerMain({
      key: image.key,
      handle: image.handle,
      generation: image.generation,
      parkLane,
    })
    const mutableImage: { park?: Int32Array; root: { threads?: OwnerThreads } } = image
    mutableImage.park = new Int32Array(parkLane, 0, 1)
    mutableImage.root.threads = threads

    const prepareGate = Promise.withResolvers<void>()
    const restoredReady = Promise.withResolvers<() => void>()
    cleanup.push(async () => prepareGate.resolve())
    let restores = 0
    let childKey = 40
    const childImage: RestoreImage = {
      ...allocateOwnerRequestArea(),
      key: childKey++,
      parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
      vfsLaneId: 40,
    }
    const continuations = new OwnerContinuations({
      kernel,
      page: {
        begin(reservation) {
          return {
            admitted: Promise.resolve(),
            async prepare() {
              await prepareGate.promise
              return childImage
            },
            restore(ready) {
              restores++
              restoredReady.resolve(ready)
            },
            failed: () => false,
            async rollback() {},
            adopt(stamp) {
              env.processTable.publishProcess(reservation.contextKey)
              releaseDirectoryStampUnit(stamp)
            },
          }
        },
      },
      prepareMain: () => () => {},
      discard() {},
      refuse() {},
      failedCleanup() {},
      fault(error) {
        throw error
      },
    })

    const reserveResult = await continuations.reserve(image, 1, continuationBody, () => {})
    expect(reserveResult).toBe(0)

    let publishedPid = 0
    const firstFinish = continuations.finish(image, 1, 0, (pid) => {
      publishedPid = pid
    })
    expect(continuations.finish(image, 1, 0, () => {})).toBe(-EAGAIN)
    expect(restores).toBe(0)

    prepareGate.resolve()
    const ready = await restoredReady.promise
    expect(restores).toBe(1)
    ready()
    await firstFinish
    expect(publishedPid).toBeGreaterThan(image.handle.pid)
  })

  for (const rollbackFinishedFirst of [false, true]) {
    for (const [label, failure, expectedErrno] of [
      ["OOM", new RangeError("out of memory"), -ENOMEM],
      ["EAGAIN", new ProcessError(EAGAIN, "prepare refused"), -EAGAIN],
    ] as const) {
      test(`PREPARE ${label} before FINISH preserves errno and release join (rollback ${rollbackFinishedFirst ? "settled before" : "joined during"} FINISH)`, async () => {
        const f = await continuationOwner(cleanup)
        const prepareGate = Promise.withResolvers<void>()
        const rollbackGate = Promise.withResolvers<void>()
        cleanup.push(async () => {
          prepareGate.resolve()
          rollbackGate.resolve()
        })
        f.hooks.prepare = async () => {
          await prepareGate.promise
          throw failure
        }
        f.hooks.rollback = () => rollbackGate.promise

        const { lane } = f.main
        const reserveId = reserve(lane)
        expect(await result(lane, reserveId)).toBe(0)
        const attempt = f.tickets[0]!

        prepareGate.resolve()
        await eventually(() => attempt.rollbacks.length, 1)

        if (rollbackFinishedFirst) {
          rollbackGate.resolve()
          await eventually(() => readAdmission(f.leader.directory).reserved, 0n)
          expect(await result(lane, finish(lane, reserveId))).toBe(expectedErrno)
        } else {
          const finishId = finish(lane, reserveId)
          await Promise.resolve()
          await Promise.resolve()
          // FINISH must wait until rollback finishes releasing resources.
          expect(lane.result(finishId)).toBeUndefined()
          rollbackGate.resolve()
          expect(await result(lane, finishId)).toBe(expectedErrno)
        }

        expect(f.deadlines).toEqual([])
        expect(attempt.adoptions).toEqual([])
        expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
      })
    }
  }

  test("snapshot transfer failure while attaching joins attach, refuses late child, and keeps errno", async () => {
    const f = await continuationOwner(cleanup)
    const prepareGate = Promise.withResolvers<void>()
    cleanup.push(async () => prepareGate.resolve())
    f.hooks.prepare = () => prepareGate.promise

    const { lane } = f.main
    const reserveId = reserve(lane)
    expect(await result(lane, reserveId)).toBe(0)
    const attempt = f.tickets[0]!

    const finishId = finish(lane, reserveId, ENOMEM)
    await eventually(() => attempt.rollbacks.length, 1)
    expect(lane.result(finishId)).toBeUndefined()

    prepareGate.resolve()
    expect(await result(lane, finishId)).toBe(-ENOMEM)
    expect(permit(attempt.child)).toBe(PermitState.REVOKED)
    expect(f.deadlines).toEqual([])
    expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
  })

  for (const afterFinish of [false, true]) {
    test(`parent retire while attaching (${afterFinish ? "after" : "before"} FINISH) joins attach and refuses late child`, async () => {
      const f = await continuationOwner(cleanup)
      const prepareGate = Promise.withResolvers<void>()
      cleanup.push(async () => prepareGate.resolve())
      f.hooks.prepare = () => prepareGate.promise

      const { lane, registration } = f.main
      const reserveId = reserve(lane)
      expect(await result(lane, reserveId)).toBe(0)
      const attempt = f.tickets[0]!
      const finishId = afterFinish ? finish(lane, reserveId) : undefined

      f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: registration.key })
      await eventually(() => attempt.rollbacks.length, 1)
      expect(hasImageSettled(f.pages, registration.key)).toBe(false)

      prepareGate.resolve()
      await eventually(() => hasImageSettled(f.pages, registration.key), true)
      expect(permit(attempt.child)).toBe(PermitState.REVOKED)
      if (finishId !== undefined) expect(lane.result(finishId)).toBeUndefined()
      expect(f.deadlines).toEqual([])
      expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
    })
  }

  test("sticky failure flipped before private convergence aborts without authorizing RESTORE", async () => {
    const f = await continuationOwner(cleanup)
    const { lane } = f.main
    const attempt = await f.stage()
    await eventually(() => attempt.transport !== undefined, true)
    // Let attach settle before FINISH arrives, then flip the sticky failure flag.
    await Promise.resolve()
    await Promise.resolve()
    attempt.failed = true

    const finishId = finish(lane, attempt.reservation.id)
    expect(await result(lane, finishId)).toBe(-EAGAIN)
    expect(permit(attempt.child)).toBe(PermitState.REVOKED)
    expect(f.deadlines).toEqual([])
    expect(attempt.adoptions).toEqual([])
    expect(readAdmission(f.leader.directory)).toMatchObject({ active: 0n, reserved: 0n })
  })
})
