import { afterEach, describe, expect, test } from "bun:test"
import { bootEpochNs } from "../core/control/boot-clock.js"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import { ServedCells } from "../browser/process-broker/served-cells.js"
import { SocketLaneManager } from "../browser/process-broker/socket-lanes.js"
import { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import {
  AttachmentName,
  ThreadAttachmentEpoch,
  type ThreadAttachmentProvider,
} from "../browser/process-broker/threads/attachments.js"
import {
  createThreadImages,
  stopThreadImages,
  type ThreadLaunchHost,
} from "../browser/process-broker/threads/launch.js"
import { ThreadParkManager } from "../browser/process-broker/threads/park.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { CompanionModuleCache } from "../interrupt/companion-store.js"
import { CellKind } from "../core/relay/description-cell.js"
import { PipeDirection } from "../core/slot-kind.js"
import {
  CONTROL_GRANT_BYTES,
  CONTROL_GRANT_STATE_BYTES,
  createSharedControlAllocator,
  ProgramBufferKind,
  type ProgramBufferMeta,
  type SharedControlGrant,
} from "../memory/control.js"
import { HolderScope } from "../memory/charges.js"
import { isValidProgramBufferMeta, PIPE_RING_KINDS } from "../memory/program-buffers.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  GroupPlan,
  pages,
  SharedMemoryLedger,
  type CountedKinds,
  type ProcessPlan,
  type SharedMemoryDeclaration,
  type SharedMemoryPlatform,
} from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import { ENDPOINT_CELL_BYTES } from "../proc/pipe/control.js"
import { OwnPipeBuffers } from "../proc/pipe/own-buffers.js"
import { pipeLayoutOf, type PipeLimits } from "../proc/pipe/ring.js"
import { PipeController, PipePublicationRegistry, type PipeSharedHandle } from "../proc/pipes.js"
import { ProcessTable } from "../proc/table.js"
import { ProcessExitKind } from "../proc/types.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { createRuntime } from "../runtime.js"
import { KernelEndpointLedger } from "../vfs/worker/kernel-endpoint-ledger.js"
import type { KernelEndpointServer } from "../vfs/worker/host-client.js"

import { FakeFinalizer, withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"
import { ControlledSpareWorker, flushMicrotasks } from "./fixtures/main-spare-harness.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import {
  bytes as watBytes,
  DONE,
  iovec,
  loaded,
  MAIN_COUNT,
  MAIN_IOV,
  PIPE,
  READ_BUFFER,
  spawnThread,
  THREAD_COUNT,
  THREAD_IOV,
  threaded,
  awaitWord,
  BUFFER,
} from "./fixtures/sibling-guests.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

useGlobalWorkerRestore(afterEach)

const ROOT = 1
const CREATOR_PID = 10
const LIMITS: PipeLimits = { capacity: 64, maxWriters: 4, maxReaders: 4 }
const RING_BYTES = pipeLayoutOf(LIMITS).bytes
const PIPE_ALL_BYTES = RING_BYTES + 4 * ENDPOINT_CELL_BYTES
const BOUNDED_COUNTS: CountedKinds = {
  fixedBuffer: true,
  sharedMemory: true,
  privateMemory: false,
}

function makePlan(pid: number): ProcessPlan {
  return {
    pid,
    executable: "part-b-test",
    guest: { kind: "declared", memories: [] },
    group: GroupPlan.NONE,
    connection: true,
    controls: true,
  }
}

function assertUnprovenCreatorDebt(platform: SharedMemoryPlatform, expectedDebt: number): void {
  const harness = setupHarness(platform)
  try {
    const creator = harness.createCreator()
    const pipe = creator.openPipe()
    pipe.reader.close()
    pipe.writer.close()
    harness.broker.pump()
    harness.flushOwnerDrops()
    harness.cells.released(pipe.readCellId)
    harness.cells.released(pipe.writeCellId)

    harness.returns.workerExited(creator.physicalWorker, false)
    creator.launched.stopped(false)
    harness.finalizer.fireAll()

    expect(harness.ledger.snapshot().debtBytes).toBe(expectedDebt)
  } finally {
    harness.broker.dispose()
    harness.reservations.dispose()
  }
}

function setupHarness(platform: SharedMemoryPlatform) {
  const finalizer = new FakeFinalizer()
  const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
  const reservations = ledger.openRuntime(platform)
  const returns = new PipeReturns(reservations.programBuffers)
  const ownerRegistered = new Map<string, PipeSharedHandle>()
  const ownerRetiredQueue: string[] = []
  const broker = new WorkerPipeBroker({
    allocateShared: (length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    returns,
    forward: {
      register: (_root, pipe) => void ownerRegistered.set(pipe.id, pipe),
      retire: (_root, id) => void ownerRetiredQueue.push(id),
    },
  })
  const cells = new ServedCells(
    {
      rootOf: () => ROOT,
      noticesArrived: () => true,
    },
    {
      posted: (allocationId, cellId) => returns.cellPosted(allocationId, cellId),
      dropped: (cellId) => returns.cellDropped(cellId),
    },
  )
  const registry = new PipePublicationRegistry()
  registry.registerProcess(CREATOR_PID)

  const createCreator = (physicalWorker: object = {}, deferReceipts = false) => {
    const ticket = reservations.admit(makePlan(CREATOR_PID))
    const launched = ticket.launched()
    const seenAllocations: ProgramBufferMeta[] = []
    const deferredReceipts: {
      readonly buffer: SharedArrayBuffer
      readonly meta?: ProgramBufferMeta
    }[] = []
    const deliverReceipt = (buffer: SharedArrayBuffer, meta?: ProgramBufferMeta) => {
      launched.controlAllocated(buffer, meta)
      if (meta) {
        seenAllocations.push(meta)
        returns.allocationCreated(meta.allocationId, physicalWorker, ROOT)
      }
    }
    const allocateShared = createSharedControlAllocator(ticket.control, (buffer, meta) => {
      if (deferReceipts) {
        deferredReceipts.push({ buffer, meta })
        return
      }
      deliverReceipt(buffer, meta)
    })
    const flushControlReceipts = () => {
      for (const receipt of deferredReceipts.splice(0)) {
        deliverReceipt(receipt.buffer, receipt.meta)
      }
    }
    const buffers = new OwnPipeBuffers({
      registry,
      limit: Infinity,
      allocateShared,
    })
    const imageToken = {}
    returns.imageMapped(ROOT, imageToken, CREATOR_PID)
    returns.workerRegistered(ROOT, physicalWorker)
    const openPipe = () => {
      const controller = new PipeController({
        ...LIMITS,
        registry,
        buffers,
        allocateShared,
      })
      const reader = controller.retain(CREATOR_PID, PipeDirection.READ)
      const writer = controller.retain(CREATOR_PID, PipeDirection.WRITE)
      const handle = reader.handle()
      const allocationId = handle.allocationId!
      const readCellId = `r-${handle.id}`
      const writeCellId = `w-${handle.id}`
      cells.post(ROOT, readCellId, {
        kind: CellKind.PIPE_FLAGS,
        buffer: reader.kernelEndpoint.pipeFlags!.buffer,
        allocationId,
      })
      cells.post(ROOT, writeCellId, {
        kind: CellKind.PIPE_FLAGS,
        buffer: writer.kernelEndpoint.pipeFlags!.buffer,
        allocationId,
      })
      broker.attach(handle, ROOT)
      return { reader, writer, handle, allocationId, readCellId, writeCellId }
    }
    return {
      ticket,
      launched,
      physicalWorker,
      imageToken,
      buffers,
      seenAllocations,
      flushControlReceipts,
      openPipe,
    }
  }

  const flushOwnerDrops = () => {
    for (const id of ownerRetiredQueue.splice(0)) {
      ownerRegistered.delete(id)
      returns.ownerRetired(id)
    }
  }

  return {
    finalizer,
    ledger,
    reservations,
    returns,
    broker,
    cells,
    registry,
    ownerRegistered,
    createCreator,
    flushOwnerDrops,
  }
}

describe("Part B physical-Worker pipe accounting", () => {
  test("reused secondary thread ending its thread (threadLeft) keeps charge held past creator exit until physical Worker exits", () => {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(128 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    const harness = setupHarness(platform)
    try {
      const creator = harness.createCreator()
      const secondaryWorker = {}
      const secondaryThreadImage = {}
      const secondaryLaneId = 7
      const secondaryAttachGen = 2
      harness.returns.imageMapped(ROOT, secondaryThreadImage, CREATOR_PID)
      harness.returns.laneMapped(ROOT, secondaryLaneId, secondaryAttachGen, secondaryWorker)

      const pipe = creator.openPipe()
      // Verify ProcessOwner received the narrower PipeSharedHandle (omitting read.lifetime).
      const forwarded = harness.ownerRegistered.get(pipe.handle.id)!
      expect("lifetime" in forwarded).toBe(false)

      // Kernel maps the pipe and offers MAP_PIPE to the secondary thread's lane.
      expect(harness.broker.mapForKernel(pipe.handle.id)).toBe(true)
      pipe.reader.close()
      pipe.writer.close()
      harness.broker.pump()
      harness.flushOwnerDrops()
      harness.cells.released(pipe.readCellId)
      harness.cells.released(pipe.writeCellId)
      harness.broker.releaseKernelPipe(pipe.handle.id, [
        { pid: CREATOR_PID, laneId: secondaryLaneId, attachGeneration: secondaryAttachGen },
      ])

      // Secondary thread finishes cleanly (`threadLeft(true)` -> Part A `imageStopped`) while its
      // physical Worker stays alive/idle for reuse.
      harness.returns.imageStopped(ROOT, secondaryThreadImage)

      // Creator physically exits cleanly and settles its bounded quota.
      harness.returns.imageStopped(ROOT, creator.imageToken)
      harness.returns.workerExited(creator.physicalWorker, true)
      creator.launched.stopped(true)

      // Creator's two 4-byte lifetime cells settled to AwaitingCollection, while the ring + two
      // fdflags cells STAY in Debt because the reused secondary physical Worker is still alive!
      const whileSecondaryAlive = harness.ledger.snapshot()
      expect(whileSecondaryAlive.debtBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)
      expect(whileSecondaryAlive.awaitingReleaseBytes).toBe(2 * ENDPOINT_CELL_BYTES)

      // Early GC receipt cannot clear Debt while secondary physical Worker lives.
      harness.finalizer.fireAll()
      expect(harness.ledger.snapshot().debtBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)

      // Secondary physical Worker finally exits cleanly -> settles ring + fdflags ONCE to 0 Debt!
      harness.returns.workerExited(secondaryWorker, true)
      const afterSecondaryExit = harness.ledger.snapshot()
      expect(afterSecondaryExit.debtBytes).toBe(0)
      expect(harness.returns.allocationRecordCount).toBe(0)
      expect(harness.returns.trackedWorkerCount).toBe(0)
    } finally {
      harness.broker.dispose()
      harness.reservations.dispose()
    }
  })

  test("final kernelUnmapped(pipeId) and cellReleased arriving after rootRetired settle cleanly under BOTH bounded and unbounded policies", async () => {
    const policies: readonly { readonly name: string; readonly platform: SharedMemoryPlatform }[] =
      [
        {
          name: "bounded",
          platform: declareSharedMemoryPlatform({
            kind: "bounded",
            budgetBytes: bytes(128 * 1024 * 1024),
            counts: BOUNDED_COUNTS,
          }),
        },
        {
          name: "unbounded",
          platform: declareSharedMemoryPlatform({ kind: "unbounded" }),
        },
      ]

    for (const { platform } of policies) {
      const harness = setupHarness(platform)
      try {
        const creator = harness.createCreator()
        const pipe = creator.openPipe()
        expect(harness.broker.mapForKernel(pipe.handle.id)).toBe(true)

        // Hand readCell to kernel so it stays tracked in ServedCells.#kernelMapped past rootRetired.
        const mappedCell = await harness.cells.cell(pipe.readCellId, ROOT)
        expect(mappedCell).toBeDefined()

        pipe.reader.close()
        pipe.writer.close()
        harness.broker.pump()
        harness.flushOwnerDrops()

        // Creator exits AND root retires BEFORE kernel releases the pipe or its mapped fdflags cell!
        harness.returns.imageStopped(ROOT, creator.imageToken)
        harness.returns.workerExited(creator.physicalWorker, true)
        creator.launched.stopped(true)
        harness.returns.rootRetired(ROOT)
        harness.cells.rootRetired(ROOT)

        // Unsettled Part B allocation & transient pipe/cell routes MUST stay reachable past rootRetired!
        expect(harness.returns.allocationRecordCount).toBe(1)
        expect(harness.returns.unsettledPipeRouteCount).toBe(1)
        expect(harness.returns.unsettledCellRouteCount).toBe(1)

        if (platform.kind === "bounded") {
          expect(harness.ledger.snapshot().debtBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)
        } else {
          // Unbounded: early receipt MUST NOT clear deferred ring/flags while kernel still maps them.
          harness.finalizer.fireAll()
          expect(harness.ledger.snapshot().reservedBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)
        }

        // Now kernel unmaps the pipe (still holding the cell).
        harness.broker.releaseKernelPipe(pipe.handle.id, [])
        expect(harness.returns.unsettledPipeRouteCount).toBe(0)
        expect(harness.returns.unsettledCellRouteCount).toBe(1)
        if (platform.kind === "bounded") {
          expect(harness.ledger.snapshot().debtBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)
        } else {
          expect(harness.ledger.snapshot().reservedBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)
        }

        // Final kernel cell release arrives -> settles cleanly!
        harness.cells.released(pipe.readCellId)
        expect(harness.returns.allocationRecordCount).toBe(0)
        expect(harness.returns.unsettledCellRouteCount).toBe(0)
        if (platform.kind === "bounded") {
          expect(harness.ledger.snapshot().debtBytes).toBe(0)
          expect(harness.ledger.snapshot().awaitingReleaseBytes).toBe(PIPE_ALL_BYTES)
        } else {
          expect(harness.ledger.snapshot().reservedBytes).toBe(0)
          expect(harness.ledger.snapshot().debtBytes).toBe(0)
        }
      } finally {
        harness.broker.dispose()
        harness.reservations.dispose()
      }
    }
  })

  test("unproven recipient stop and unproven creator stop keep permanent Debt under both policies", () => {
    // 1. Bounded: proven creator + unproven recipient keeps ring + fdflags in permanent Debt
    //    while creator's 8 B lifetime cells settle cleanly.
    {
      const platform = declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(128 * 1024 * 1024),
        counts: BOUNDED_COUNTS,
      })
      const harness = setupHarness(platform)
      try {
        const creator = harness.createCreator()
        const recipientWorker = {}
        const pipe = creator.openPipe()
        harness.returns.workerMappedAllocations(recipientWorker, [pipe.allocationId], ROOT)
        pipe.reader.close()
        pipe.writer.close()
        harness.broker.pump()
        harness.flushOwnerDrops()
        harness.cells.released(pipe.readCellId)
        harness.cells.released(pipe.writeCellId)

        harness.returns.workerExited(creator.physicalWorker, true)
        creator.launched.stopped(true)
        harness.returns.workerExited(recipientWorker, false)
        harness.finalizer.fireAll()

        expect(harness.ledger.snapshot().debtBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)
        expect(harness.returns.allocationRecordCount).toBe(0)
      } finally {
        harness.broker.dispose()
        harness.reservations.dispose()
      }
    }

    // 2. Bounded: unproven creator keeps entire 64 MiB control quota + 8 B state word as Debt.
    assertUnprovenCreatorDebt(
      declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(128 * 1024 * 1024),
        counts: BOUNDED_COUNTS,
      }),
      CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES,
    )

    // 3. Unbounded: unproven creator keeps all 5 pipe buffers as permanent Debt.
    assertUnprovenCreatorDebt(declareSharedMemoryPlatform({ kind: "unbounded" }), PIPE_ALL_BYTES)
  })

  test("2,000 pipe reuses with an earlier recipient still mapped keep O(1) Part B records and settle once on recipient exit", () => {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(256 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    const harness = setupHarness(platform)
    try {
      const creator = harness.createCreator()
      const earlierRecipient = {}
      const earlierThreadImage = {}
      harness.returns.imageMapped(ROOT, earlierThreadImage, CREATOR_PID)
      harness.returns.workerRegistered(ROOT, earlierRecipient)

      // Spy on programBuffers.finished calls to prove settlement fires ONCE per kind group.
      const finishedCalls: {
        readonly allocationId: string
        readonly kinds: readonly ProgramBufferKind[]
      }[] = []
      const origFinished = harness.reservations.programBuffers.finished.bind(
        harness.reservations.programBuffers,
      )
      // Wrap via a second PipeReturns sharing the same programBuffers with a typed forwarding sink.
      const trackingReturns = new PipeReturns({
        finished: (allocationId, kinds) => {
          finishedCalls.push({ allocationId, kinds })
          origFinished(allocationId, kinds)
        },
        unproven: (allocationId, kinds) =>
          harness.reservations.programBuffers.unproven(allocationId, kinds),
        expose: (allocationId, kinds) =>
          harness.reservations.programBuffers.expose(allocationId, kinds),
        exposeAll: () => harness.reservations.programBuffers.exposeAll(),
      })

      const retired: string[] = []
      const broker = new WorkerPipeBroker({
        returns: trackingReturns,
        forward: { register() {}, retire: (_root, id) => void retired.push(id) },
      })
      const cells = new ServedCells(
        { rootOf: () => ROOT, noticesArrived: () => true },
        {
          posted: (allocationId, cellId) => trackingReturns.cellPosted(allocationId, cellId),
          dropped: (cellId) => trackingReturns.cellDropped(cellId),
        },
      )

      const creatorWorker = {}
      const creatorImage = {}
      trackingReturns.imageMapped(ROOT, creatorImage, CREATOR_PID)
      trackingReturns.workerRegistered(ROOT, creatorWorker)

      const ticket = harness.reservations.admit(makePlan(CREATOR_PID + 1))
      const launched = ticket.launched()
      const allocateShared = createSharedControlAllocator(ticket.control, (buffer, meta) => {
        launched.controlAllocated(buffer, meta)
        if (meta) trackingReturns.allocationCreated(meta.allocationId, creatorWorker, ROOT)
      })
      const buffers = new OwnPipeBuffers({
        registry: harness.registry,
        limit: Infinity,
        allocateShared,
      })

      const openUse = () => {
        const controller = new PipeController({
          ...LIMITS,
          registry: harness.registry,
          buffers,
          allocateShared,
        })
        const reader = controller.retain(CREATOR_PID, PipeDirection.READ)
        const writer = controller.retain(CREATOR_PID, PipeDirection.WRITE)
        const handle = reader.handle()
        const allocationId = handle.allocationId!
        const rCell = `r-${handle.id}`
        const wCell = `w-${handle.id}`
        cells.post(ROOT, rCell, {
          kind: CellKind.PIPE_FLAGS,
          buffer: reader.kernelEndpoint.pipeFlags!.buffer,
          allocationId,
        })
        cells.post(ROOT, wCell, {
          kind: CellKind.PIPE_FLAGS,
          buffer: writer.kernelEndpoint.pipeFlags!.buffer,
          allocationId,
        })
        broker.attach(handle, ROOT)
        return { reader, writer, handle, allocationId, rCell, wCell }
      }

      // Use #1: mapped into earlierRecipient, whose logical thread ends while its physical Worker lives.
      const first = openUse()
      const stableAllocationId = first.allocationId
      trackingReturns.workerMappedAllocations(earlierRecipient, [stableAllocationId], ROOT)
      first.reader.close()
      first.writer.close()
      broker.pump()
      for (const id of retired.splice(0)) trackingReturns.ownerRetired(id)
      cells.released(first.rCell)
      cells.released(first.wCell)

      // Reuse the EXACT same physical buffer 2,000 times while earlierRecipient stays mapped!
      const REUSES = 2000
      for (let i = 0; i < REUSES; i++) {
        const next = openUse()
        expect(next.handle.buffer).toBe(first.handle.buffer)
        expect(next.allocationId).toBe(stableAllocationId)
        next.reader.close()
        next.writer.close()
        broker.pump()
        for (const id of retired.splice(0)) trackingReturns.ownerRetired(id)
        cells.released(next.rCell)
        cells.released(next.wCell)
      }

      // Part B MUST track 1 distinct physical allocation, 2 distinct physical Workers, and 0
      // unsettled transient pipe/cell routes (NEVER proportional to 2,000 reuses!).
      expect(trackingReturns.allocationRecordCount).toBe(1)
      expect(trackingReturns.trackedWorkerCount).toBe(2)
      expect(trackingReturns.unsettledPipeRouteCount).toBe(0)
      expect(trackingReturns.unsettledCellRouteCount).toBe(0)
      expect(finishedCalls).toHaveLength(0)

      // Creator exits cleanly -> only creator's lifetime cells settle; ring + fdflags stay held.
      trackingReturns.imageStopped(ROOT, creatorImage)
      trackingReturns.workerExited(creatorWorker, true)
      launched.stopped(true)
      expect(finishedCalls).toHaveLength(1)
      expect(finishedCalls[0]!.kinds).toEqual([
        ProgramBufferKind.PIPE_READ_LIFETIME,
        ProgramBufferKind.PIPE_WRITE_LIFETIME,
      ])
      expect(trackingReturns.allocationRecordCount).toBe(1)
      expect(trackingReturns.trackedWorkerCount).toBe(1)
      expect(harness.ledger.snapshot().debtBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)

      // Earlier recipient physically exits -> ring + fdflags settle ONCE!
      trackingReturns.workerExited(earlierRecipient, true)
      expect(finishedCalls).toHaveLength(2)
      expect(finishedCalls[1]!.kinds).toEqual([
        ProgramBufferKind.PIPE_RING,
        ProgramBufferKind.PIPE_READ_FLAGS,
        ProgramBufferKind.PIPE_WRITE_FLAGS,
      ])
      expect(trackingReturns.allocationRecordCount).toBe(0)
      expect(trackingReturns.trackedWorkerCount).toBe(0)
      expect(harness.ledger.snapshot().debtBytes).toBe(0)

      const programBufferHolders = harness.ledger
        .snapshot()
        .holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER)
      expect(programBufferHolders).toHaveLength(5)
      for (const holder of programBufferHolders) {
        expect(holder.state).toBe(ChargeState.AwaitingCollection)
      }

      broker.dispose()
      creator.launched.stopped(true)
    } finally {
      harness.broker.dispose()
      harness.reservations.dispose()
    }
  })

  test("KernelEndpointLedger.stop() releases mapped PIPE_FLAGS cells so Part B settles after kernel stop", async () => {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(128 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    const harness = setupHarness(platform)
    try {
      const server: KernelEndpointServer = {
        map: async () => undefined,
        create: () => undefined,
        release: async () => undefined,
        unmap: (pipeId, recipients) => harness.broker.releaseKernelPipe(pipeId, recipients),
        fault: () => {},
        cell: (cellId, installer) => harness.cells.cell(cellId, installer),
        cellReleased: (cellId) => harness.cells.released(cellId),
        terminalReleased: () => {},
      }
      const endpointLedger = new KernelEndpointLedger(server)
      const serving = endpointLedger.serving()

      const creator = harness.createCreator()
      const pipe = creator.openPipe()
      const mappedRead = await serving.cell(pipe.readCellId, ROOT)
      expect(mappedRead).toBeDefined()

      pipe.reader.close()
      pipe.writer.close()
      harness.broker.pump()
      harness.flushOwnerDrops()
      harness.cells.rootRetired(ROOT)
      harness.returns.imageStopped(ROOT, creator.imageToken)
      harness.returns.workerExited(creator.physicalWorker, true)
      creator.launched.stopped(true)

      // Still held because kernel mapped `pipe.readCellId` and hasn't released it yet.
      expect(harness.ledger.snapshot().debtBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)

      // Kernel stops -> KernelEndpointLedger.stop() releases all mapped cells -> settles to 0 Debt!
      endpointLedger.stop()
      expect(harness.ledger.snapshot().debtBytes).toBe(0)
      expect(harness.returns.allocationRecordCount).toBe(0)
    } finally {
      harness.broker.dispose()
      harness.reservations.dispose()
    }
  })

  test("KernelEndpointLedger with embedder exposure exposes mapped pipe rings and PIPE_FLAGS cells even across pre-registration ordering", async () => {
    for (const platform of [
      declareSharedMemoryPlatform({ kind: "unbounded" }),
      declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(128 * 1024 * 1024),
        counts: BOUNDED_COUNTS,
      }),
    ]) {
      const harness = setupHarness(platform)
      try {
        const creator = harness.createCreator()
        const pipe = creator.openPipe()
        await mapAndReleasePipeThroughEmbedderFs(harness, pipe)
        harness.returns.imageStopped(ROOT, creator.imageToken)
        harness.returns.workerExited(creator.physicalWorker, true)
        creator.launched.stopped(true)

        // Also verify pre-registration exposure race: expose() before SHARED_CONTROL_ALLOCATION arrives.
        const preAllocId = "pre-registered-alloc"
        harness.reservations.programBuffers.expose(preAllocId, PIPE_RING_KINDS)
        const preCreator = harness.createCreator()
        const preTicket = preCreator.ticket
        const preAlloc = createSharedControlAllocator(preTicket.control, (buffer, meta) => {
          preCreator.launched.controlAllocated(buffer, meta)
          if (meta)
            harness.returns.allocationCreated(meta.allocationId, preCreator.physicalWorker, ROOT)
        })
        preAlloc(RING_BYTES, { kind: ProgramBufferKind.PIPE_RING, allocationId: preAllocId })
        harness.returns.imageStopped(ROOT, preCreator.imageToken)
        harness.returns.workerExited(preCreator.physicalWorker, true)
        preCreator.launched.stopped(true)

        // Dispose runtime while GC is still withheld -> exposed ring + 2 flags cells + pre-exposed ring MUST stay held!
        harness.broker.dispose()
        harness.reservations.dispose()
        const remaining = harness.ledger
          .snapshot()
          .holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER)
        expect(remaining).toHaveLength(4)
        expect(remaining.filter((holder) => holder.declaredBytes === RING_BYTES)).toHaveLength(2)
        expect(harness.ledger.snapshot().debtBytes).toBe(0)

        // Finalization receipts clear all 4 exposed holders cleanly.
        harness.finalizer.fireAll()
        expect(
          harness.ledger
            .snapshot()
            .holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER),
        ).toHaveLength(0)
      } finally {
        harness.broker.dispose()
        harness.reservations.dispose()
      }
    }
  })

  test("cross-channel map+unmap and cell+cellReleased before SHARED_CONTROL_ALLOCATION preserve exposure in both unbounded and bounded modes", async () => {
    await runPreReceiptCrossChannelExposureCheck(declareSharedMemoryPlatform({ kind: "unbounded" }))
    await runPreReceiptCrossChannelExposureCheck(
      declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(256 * 1024 * 1024),
        counts: BOUNDED_COUNTS,
      }),
    )
  })

  test("custom workers.fs (embedderKernel, processesPrivate === true) keeps mapped pipe ring and PIPE_FLAGS cells exposed until GC receipts", async () => {
    await runCustomFsWorkerPipeExposureCheck(declareSharedMemoryPlatform({ kind: "unbounded" }))
    await runCustomFsWorkerPipeExposureCheck(
      declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(256 * 1024 * 1024),
        counts: BOUNDED_COUNTS,
      }),
    )
  }, 30_000)

  test("runtime.boot('/sbin/init') with custom workers.preview1 exposes all 5 PROGRAM_BUFFER pipe holders with GC withheld", async () => {
    await runCustomPreview1BootExposureCheck(declareSharedMemoryPlatform({ kind: "unbounded" }))
    await runCustomPreview1BootExposureCheck(
      declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(256 * 1024 * 1024),
        counts: BOUNDED_COUNTS,
      }),
    )
  }, 30_000)

  test("secondary thread publishThreadImage registers inherited main.transport.resources pipe allocations on all 3 physical Workers", async () => {
    await runThreeWorkerInheritedPipeCase(true)
    await runThreeWorkerInheritedPipeCase(false)
  })

  test("isValidProgramBufferMeta rejects malformed metadata and accepts valid pipe buffer descriptors", () => {
    const fixedRing = new SharedArrayBuffer(64)
    const fixedCell = new SharedArrayBuffer(ENDPOINT_CELL_BYTES)
    const growable = Reflect.construct(SharedArrayBuffer, [64, { maxByteLength: 128 }])
    expect(
      isValidProgramBufferMeta(fixedRing, {
        kind: ProgramBufferKind.PIPE_RING,
        allocationId: "alloc-ok",
      }),
    ).toBe(true)
    expect(
      isValidProgramBufferMeta(fixedCell, {
        kind: ProgramBufferKind.PIPE_READ_FLAGS,
        allocationId: "alloc-ok",
      }),
    ).toBe(true)
    expect(isValidProgramBufferMeta(fixedRing, null)).toBe(false)
    expect(isValidProgramBufferMeta(fixedRing, "bad")).toBe(false)
    expect(
      isValidProgramBufferMeta(fixedRing, { kind: ProgramBufferKind.PIPE_RING, allocationId: "" }),
    ).toBe(false)
    expect(
      isValidProgramBufferMeta(fixedRing, {
        kind: ProgramBufferKind.PIPE_RING,
        allocationId: "x".repeat(129),
      }),
    ).toBe(false)
    expect(isValidProgramBufferMeta(fixedRing, { kind: "unknown", allocationId: "alloc-1" })).toBe(
      false,
    )
    expect(
      isValidProgramBufferMeta(new SharedArrayBuffer(8), {
        kind: ProgramBufferKind.PIPE_READ_FLAGS,
        allocationId: "alloc-1",
      }),
    ).toBe(false)
    expect(
      isValidProgramBufferMeta(growable, {
        kind: ProgramBufferKind.PIPE_RING,
        allocationId: "alloc-1",
      }),
    ).toBe(false)
  })
})

const FS_WORKER_URL = new URL("../browser/fs-worker.ts", import.meta.url)
const PREVIEW1_WORKER_URL = new URL("../browser/preview1-worker.ts", import.meta.url)

const TWO_THREAD_PIPE_VFS_WASM = await threaded(
  `
    (if (call $pipe (i32.const ${PIPE})) (then (call $proc_exit (i32.const 1))))
    ${watBytes(BUFFER, "ok")}
    ${iovec(MAIN_IOV, BUFFER, 2)}
    (if (call $fd_write (i32.load (i32.const ${PIPE + 4})) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))
      (then (call $proc_exit (i32.const 2))))
    ${spawnThread()}
    ${awaitWord(DONE)}
    (drop (call $fd_close (i32.load (i32.const ${PIPE}))))
    (drop (call $fd_close (i32.load (i32.const ${PIPE + 4}))))
  `,
  `
    (drop (call $fd_fdstat_set_flags ${loaded(PIPE)} (i32.const 0)))
    ${iovec(THREAD_IOV, READ_BUFFER, 4)}
    (drop (call $fd_read ${loaded(PIPE)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT})))
  `,
  `(import "wasi_snapshot_preview1" "fd_fdstat_set_flags" (func $fd_fdstat_set_flags (param i32 i32) (result i32)))`,
)

const INIT_PIPE_WASM = await compileWat(
  "s2-init-pipe.wat",
  `(module
    (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1 1)
    (func (export "_start")
      (if (call $pipe (i32.const 16)) (then (call $proc_exit (i32.const 1))))
      (drop (call $fd_close (i32.load (i32.const 16))))
      (drop (call $fd_close (i32.load (i32.const 20))))
      (call $proc_exit (i32.const 0))))`,
)

async function waitForSettledProgramBuffers(
  ledger: SharedMemoryLedger,
  expectedCount: number,
): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const snap = ledger.snapshot()
    const liveGrants = snap.holders.some(
      (holder) => holder.label === "guest-control" && holder.state === ChargeState.Live,
    )
    const progHolders = snap.holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER)
    if (!liveGrants && progHolders.length >= expectedCount && snap.debtBytes === 0) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function assertExposedProgramBuffers(
  ledger: SharedMemoryLedger,
  expectedCount: number,
  fireAllReceipts: () => number,
  run: () => Promise<void>,
): Promise<void> {
  await run()
  const afterDispose = ledger
    .snapshot()
    .holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER)
  expect(afterDispose).toHaveLength(expectedCount)
  expect(afterDispose.some((holder) => holder.declaredBytes > ENDPOINT_CELL_BYTES)).toBe(true)
  for (const holder of afterDispose) {
    expect(holder.state).toBe(ChargeState.AwaitingCollection)
  }
  expect(ledger.snapshot().debtBytes).toBe(0)

  fireAllReceipts()
  expect(
    ledger.snapshot().holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER),
  ).toHaveLength(0)
}

function createExposedEndpointServing(
  harness: ReturnType<typeof setupHarness>,
  handle: PipeSharedHandle,
): KernelEndpointServer {
  const server: KernelEndpointServer = {
    map: async (pipeId) =>
      harness.broker.mapForKernel(pipeId) ? { ...handle, rootPid: ROOT } : undefined,
    create: () => undefined,
    release: async () => undefined,
    unmap: (pipeId, recipients) => harness.broker.releaseKernelPipe(pipeId, recipients),
    fault: () => {},
    cell: (cellId, installer) => harness.cells.cell(cellId, installer),
    cellAllocationId: (cellId) => harness.cells.allocationIdOf(cellId),
    cellReleased: (cellId) => harness.cells.released(cellId),
    terminalReleased: () => {},
  }
  return new KernelEndpointLedger(server, {
    reservations: harness.reservations,
  }).serving()
}

async function mapAndReleasePipeThroughEmbedderFs(
  harness: ReturnType<typeof setupHarness>,
  pipe: ReturnType<
    ReturnType<typeof setupHarness>["createCreator"]
  >["openPipe"] extends () => infer P
    ? P
    : never,
): Promise<void> {
  const serving = createExposedEndpointServing(harness, pipe.handle)
  expect(await serving.map(pipe.handle.id, ROOT)).toBeDefined()
  expect(await serving.cell(pipe.readCellId, ROOT)).toBeDefined()
  pipe.reader.close()
  pipe.writer.close()
  harness.broker.pump()
  harness.flushOwnerDrops()
  serving.unmap(pipe.handle.id, [])
  serving.cellReleased(pipe.readCellId)
  harness.cells.released(pipe.writeCellId)
}

async function runPreReceiptCrossChannelExposureCheck(
  platform: SharedMemoryPlatform,
): Promise<void> {
  const harness = setupHarness(platform)
  try {
    const creator = harness.createCreator({}, true)
    const pipe = creator.openPipe()
    // Embedder workers.fs maps and releases BOTH the pipe ring and PIPE_FLAGS cell BEFORE
    // SHARED_CONTROL_ALLOCATION arrives on the creator Worker's message port.
    await mapAndReleasePipeThroughEmbedderFs(harness, pipe)
    expect(harness.returns.allocationRecordCount).toBe(0)

    // Now the creator Worker's SHARED_CONTROL_ALLOCATION receipts arrive, then creator exits.
    creator.flushControlReceipts()
    harness.returns.imageStopped(ROOT, creator.imageToken)
    harness.returns.workerExited(creator.physicalWorker, true)
    creator.launched.stopped(true)

    harness.broker.dispose()
    harness.reservations.dispose()
    const remaining = harness.ledger
      .snapshot()
      .holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER)
    expect(remaining).toHaveLength(3)
    expect(remaining.filter((holder) => holder.declaredBytes === RING_BYTES)).toHaveLength(1)
    expect(remaining.filter((holder) => holder.declaredBytes === ENDPOINT_CELL_BYTES)).toHaveLength(
      2,
    )
    for (const holder of remaining) {
      expect(holder.state).toBe(ChargeState.AwaitingCollection)
    }
    expect(harness.ledger.snapshot().debtBytes).toBe(0)

    harness.finalizer.fireAll()
    expect(
      harness.ledger
        .snapshot()
        .holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER),
    ).toHaveLength(0)
  } finally {
    harness.broker.dispose()
    harness.reservations.dispose()
  }
}

async function runCustomFsWorkerPipeExposureCheck(
  platform: SharedMemoryDeclaration,
): Promise<void> {
  await withIsolatedLedger(platform, async ({ ledger, fireAllReceipts }) => {
    await assertExposedProgramBuffers(ledger, 3, fireAllReceipts, async () => {
      const runtime = createRuntime({
        filesystem: { storage: "memory" },
        sharedMemory: platform,
        workers: { fs: () => new Worker(FS_WORKER_URL, { type: "module" }) },
      })
      try {
        await runtime.filesystem.mkdirp("/bin")
        await runtime.filesystem.writeFile("/bin/pipe-vfs", TWO_THREAD_PIPE_VFS_WASM, {
          mode: 0o755,
        })
        const child = runtime.spawn("/bin/pipe-vfs", [])
        const result = await child.result
        expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
        const expectedBeforeDispose = platform.kind === "unbounded" ? 3 : 5
        await waitForSettledProgramBuffers(ledger, expectedBeforeDispose)
        expect(
          ledger.snapshot().holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER),
        ).toHaveLength(expectedBeforeDispose)
      } finally {
        await runtime.dispose()
      }
    })
  })
}

async function runCustomPreview1BootExposureCheck(
  platform: SharedMemoryDeclaration,
): Promise<void> {
  await withIsolatedLedger(platform, async ({ ledger, fireAllReceipts }) => {
    await assertExposedProgramBuffers(ledger, 5, fireAllReceipts, async () => {
      const runtime = createRuntime({
        filesystem: { storage: "memory" },
        sharedMemory: platform,
        workers: { preview1: () => new Worker(PREVIEW1_WORKER_URL, { type: "module" }) },
      })
      try {
        await runtime.filesystem.mkdirp("/sbin")
        await runtime.filesystem.writeFile("/sbin/init", INIT_PIPE_WASM, { mode: 0o755 })
        const booted = await runtime.boot("/sbin/init")
        await booted.result
        await booted.console.closeAndDrain()
        await waitForSettledProgramBuffers(ledger, 5)
        expect(
          ledger.snapshot().holders.filter((holder) => holder.scope === HolderScope.PROGRAM_BUFFER),
        ).toHaveLength(5)
      } finally {
        await runtime.dispose()
      }
    })
  })
}

function makeThreadHarnessProviders(
  recordMap: Map<
    number,
    { ownerImage?: number; sibling?: ReturnType<typeof createTestVfsIdentity> }
  >,
  openPorts: MessagePort[],
): ThreadAttachmentProvider[] {
  const makeChannel = () => {
    const ch = new MessageChannel()
    openPorts.push(ch.port1, ch.port2)
    return ch.port1
  }
  return [
    {
      name: AttachmentName.PARK,
      attach: () => new SharedArrayBuffer(32),
      revoke: () => {},
      detach: () => {},
    },
    {
      name: AttachmentName.WAIT,
      attach: () => undefined,
      revoke: () => {},
      detach: () => {},
    },
    {
      name: AttachmentName.SOCKET,
      attach: () => undefined,
      revoke: () => {},
      detach: () => {},
    },
    {
      name: AttachmentName.FS,
      attach: ({ tid }) => {
        const sibling = { ...createTestVfsIdentity(), port: makeChannel(), attachGeneration: 3 }
        const entry = recordMap.get(tid)
        if (entry) entry.sibling = sibling
        return sibling
      },
      revoke: () => {},
      detach: () => {},
    },
    {
      name: AttachmentName.OWNER,
      attach: ({ tid }) => {
        const entry = recordMap.get(tid)
        if (entry) entry.ownerImage = 99
        return {
          key: 99,
          channel: {
            doorbell: new SharedArrayBuffer(4),
            lane: new SharedArrayBuffer(24),
            body: new SharedArrayBuffer(128),
            attachments: makeChannel(),
            fault: new SharedArrayBuffer(4),
          },
        }
      },
      revoke: () => {},
      detach: () => {},
    },
  ]
}

async function runThreeWorkerInheritedPipeCase(secondaryProven: boolean): Promise<void> {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(256 * 1024 * 1024),
    counts: BOUNDED_COUNTS,
  })
  const harness = setupHarness(platform)
  const locks = new FakeLocks()
  const openPorts: MessagePort[] = []
  let secondaryWorker!: ControlledSpareWorker
  const workers = new ReadyWorkerPool({ canSpeculateMain: () => false })
  const table = new ProcessTable()
  const terminalOutputs = new TerminalOutputs(
    { table, reservations: harness.reservations, processesPrivate: () => true },
    () => false,
    () => {},
  )
  const threadParks = new ThreadParkManager(harness.reservations, () => true)
  const socketLanes = new SocketLaneManager({
    reservations: harness.reservations,
    suspended: () => false,
    report: () => {},
  })
  try {
    // Worker 1 (parent creator) allocates a 251,720 B pipe + 4 cells.
    const parent = harness.createCreator()
    const pipe = parent.openPipe()

    // Worker 2 (child main) inherits the pipe via transport.resources (NO initialPipeMaps!).
    const childMainWorker = {}
    const childTransport = createWorkerProcessTransport({
      pid: 20,
      job: 20,
    })
    childTransport.resources.push({ kind: ResourceKind.PIPE, endpoint: pipe.handle })
    harness.returns.workerMappedAllocations(childMainWorker, [pipe.allocationId], ROOT)

    const backing = harness.reservations.sharedGuests.create({
      owner: { directory: "d", pid: 20, generation: 1 },
      initialPages: pages(1),
      actualMaximumPages: pages(2),
      sourceMaximumPages: pages(2),
    })
    const threadsMap = new Map<number, never>()
    const sharedGuest = {
      backing,
      alias: backing.alias(1),
      exitClaimant: new SharedArrayBuffer(4),
      threaded: true,
      nextWorker: 2,
      workers: new Set(),
      threads: threadsMap,
      launch: {
        worker: () => {
          secondaryWorker = new ControlledSpareWorker({
            locks,
            clientId: `sec-${secondaryProven ? "ok" : "unproven"}`,
            autoExitOnTerminate: false,
            onTerminate: secondaryProven
              ? undefined
              : () => {
                  throw new Error("secondary terminate refused")
                },
          })
          return secondaryWorker.asWorker()
        },
        request: {
          module: {} as WebAssembly.Module,
          args: ["/bin/threaded-child"],
          env: {},
          interruptible: false,
        },
      },
      sealed: false,
      ended: false,
    }
    const attachments = new ThreadAttachmentEpoch(
      1,
      makeThreadHarnessProviders(
        threadsMap as unknown as Map<
          number,
          { ownerImage?: number; sibling?: ReturnType<typeof createTestVfsIdentity> }
        >,
        openPorts,
      ),
      () => {},
    )
    const outcome = workerProcessState(childTransport).signals.outcome
    const main = {
      generation: 1,
      transport: childTransport,
      identity: { pid: 20, parentPid: CREATOR_PID, rootPid: ROOT, job: 20, directory: "d" },
      physicalWorker: childMainWorker,
      filesystem: createTestVfsIdentity(),
      context: {
        pid: 20,
        parentPid: CREATOR_PID,
        rootPid: ROOT,
        job: 20,
        generation: 1,
        request: { executable: "/bin/threaded-child" },
        outcome,
        registerRevocation: () => () => {},
      },
      ownerImage: 1,
      attachments,
      sharedGuest,
      stopping: false,
    }

    const host: ThreadLaunchHost = {
      reservations: harness.reservations,
      companions: new CompanionModuleCache({ reservations: harness.reservations }),
      threadParks,
      socketLanes,
      egress: { acceptImage: () => {} },
      laneProcess: () => ({ egress: undefined, image: { generation: 1 } }) as never,
      filesystem: {
        endLane: async () => () => {},
        revokeLane: async () => {},
      } as never,
      workers,
      pipes: harness.broker,
      pipeReturns: harness.returns,
      terminalOutputs,
      hostIdentity: null,
      bootEpochNs: bootEpochNs(),
      images: {
        threadReady: () => {},
        threadFailed: () => {},
        report: (error: unknown) => {
          throw error
        },
        retireProcessOwnerImage: () => Promise.resolve(),
        processOwnerImageStopSettled: () => {},
        processOwnerImageStopped: () => {},
        notifyExecutionStopped: () => {},
        processOwnerImageDrain: () => ({
          pending: () => false,
          drain: () => undefined,
          terminated: () => {},
        }),
        signalStop: () => {},
      } as never,
      registerPark: () => () => {},
      mainImage: () => main as never,
      enrollOperations: () => undefined,
      processMessage: () => {},
      processEnded: () => {},
      processFailed: () => {},
    }

    // Worker 3 (secondary thread) launches via publishThreadImage() receiving main.transport.resources!
    const threadImages = createThreadImages(host)
    threadImages.launch({
      pid: 20,
      mainImage: 1,
      tid: 2,
      startArg: 0,
      ticket: 1,
      creator: 1,
      rooted: true,
    })
    await flushMicrotasks(12)
    expect(secondaryWorker).toBeDefined()

    // Malformed SHARED_CONTROL_ALLOCATION on secondary thread MUST NOT insert into PipeReturns.
    const secGrant = (secondaryWorker.posted[0] as { readonly controlGrant: SharedControlGrant })
      .controlGrant
    const badAlloc = createSharedControlAllocator(secGrant, (buffer, meta) => {
      secondaryWorker.deliverMessage({
        type: WorkerMessageType.SHARED_CONTROL_ALLOCATION,
        buffer,
        meta,
      })
    })
    badAlloc(64, { kind: "invalid-kind", allocationId: "bad-thread-alloc" } as never)
    expect(harness.returns.allocationRecordCount).toBe(1)

    // All 3 physical Workers (parent, child main, secondary thread) MUST be registered on allocId!
    expect(harness.returns.trackedWorkerCount).toBe(3)

    // Close pipe ends, drop broker/owner/cells, and exit BOTH parent AND child main cleanly.
    pipe.reader.close()
    pipe.writer.close()
    harness.broker.pump()
    harness.flushOwnerDrops()
    harness.cells.released(pipe.readCellId)
    harness.cells.released(pipe.writeCellId)
    harness.returns.imageStopped(ROOT, parent.imageToken)
    harness.returns.workerExited(parent.physicalWorker, true)
    parent.launched.stopped(true)
    harness.returns.workerExited(childMainWorker, true)
    harness.finalizer.fireAll()

    // Charge MUST stay held in Debt solely because Worker 3 (secondary thread) is still alive!
    expect(harness.returns.allocationRecordCount).toBe(1)
    expect(harness.returns.trackedWorkerCount).toBe(1)
    expect(harness.ledger.snapshot().debtBytes).toBe(RING_BYTES + 2 * ENDPOINT_CELL_BYTES)

    // Now stop Worker 3 (secondary thread).
    const secRecord = Array.from(sharedGuest.workers)[0] as {
      readonly exited: PromiseWithResolvers<void>
    }
    const stops = stopThreadImages(host, main as never)
    if (secondaryProven) {
      queueMicrotask(() => secondaryWorker.completePhysicalExit())
      await Promise.all(stops)
      await secRecord.exited.promise
      expect(harness.returns.allocationRecordCount).toBe(0)
      expect(harness.returns.trackedWorkerCount).toBe(0)
      expect(harness.ledger.snapshot().debtBytes).toBe(0)
      return
    }
    await Promise.allSettled(stops)
    await secRecord.exited.promise
    harness.finalizer.fireAll()
    expect(harness.returns.allocationRecordCount).toBe(0)
    const debtProgHolders = harness.ledger
      .snapshot()
      .holders.filter(
        (holder) =>
          holder.scope === HolderScope.PROGRAM_BUFFER && holder.state === ChargeState.Debt,
      )
    expect(debtProgHolders).toHaveLength(3)
    expect(debtProgHolders.reduce((sum, holder) => sum + holder.declaredBytes, 0)).toBe(
      RING_BYTES + 2 * ENDPOINT_CELL_BYTES,
    )
  } finally {
    terminalOutputs.clear()
    workers.dispose()
    for (const port of openPorts) port.close()
    harness.broker.dispose()
    harness.reservations.dispose()
  }
}
