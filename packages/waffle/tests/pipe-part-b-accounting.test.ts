import { describe, expect, test } from "bun:test"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import { ServedCells } from "../browser/process-broker/served-cells.js"
import { CellKind } from "../core/relay/description-cell.js"
import { PipeDirection } from "../core/slot-kind.js"
import {
  CONTROL_GRANT_BYTES,
  CONTROL_GRANT_STATE_BYTES,
  createSharedControlAllocator,
  ProgramBufferKind,
  type ProgramBufferMeta,
} from "../memory/control.js"
import { HolderScope } from "../memory/charges.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  GroupPlan,
  SharedMemoryLedger,
  type CountedKinds,
  type ProcessPlan,
  type SharedMemoryPlatform,
} from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import { ENDPOINT_CELL_BYTES } from "../proc/pipe/control.js"
import { OwnPipeBuffers } from "../proc/pipe/own-buffers.js"
import { pipeLayoutOf, type PipeLimits } from "../proc/pipe/ring.js"
import { PipeController, PipePublicationRegistry, type PipeSharedHandle } from "../proc/pipes.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { KernelEndpointLedger } from "../vfs/worker/kernel-endpoint-ledger.js"
import type { KernelEndpointServer } from "../vfs/worker/host-client.js"

import { FakeFinalizer } from "./fixtures/fake-finalizer.js"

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

  const createCreator = (physicalWorker: object = {}) => {
    const ticket = reservations.admit(makePlan(CREATOR_PID))
    const launched = ticket.launched()
    const seenAllocations: ProgramBufferMeta[] = []
    const allocateShared = createSharedControlAllocator(ticket.control, (buffer, meta) => {
      launched.controlAllocated(buffer, meta)
      if (meta) {
        seenAllocations.push(meta)
        returns.allocationCreated(meta.allocationId, physicalWorker, ROOT)
      }
    })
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
    return { ticket, launched, physicalWorker, imageToken, buffers, seenAllocations, openPipe }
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
})
