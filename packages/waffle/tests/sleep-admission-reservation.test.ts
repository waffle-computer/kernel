import { expect, test } from "bun:test"
import { NOTIFICATION_STATE_BYTES } from "../browser/notification-relay.js"
import { CompanionTransferResponder } from "../browser/process-broker/continuation/companion-transfer.js"
import { MainImageAdmissionGate } from "../browser/process-broker/sleep/admission.js"
import { inPlaceAttachShapes } from "../browser/process-broker/threads/main-launch.js"
import { ThreadParkManager } from "../browser/process-broker/threads/park.js"
import { SharedMemoryHost } from "../browser/process-broker/threads/shared-memory.js"
import {
  WorkerAdmissions,
  type MainCompanionPlan,
  type WorkerAdmission,
} from "../browser/process-broker/worker-plan.js"
import { COMPANION_TRANSFER_BYTES } from "../core/control/companion-transfer.js"
import { PARK_LANE_BYTES } from "../core/control/park-lane.js"
import { SLEEP_CONTROL_BYTES } from "../core/control/sleep.js"
import { CONTROL_GRANT_BYTES, CONTROL_GRANT_STATE_BYTES } from "../memory/control.js"
import { declareModuleMemory } from "../memory/declarations.js"
import { reservationUpdates } from "../memory/runtime-budget.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type RuntimeReservations,
} from "../memory/reservations.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { VFS_CELL_BYTES, VFS_LANE_BYTES, VFS_SLOT_TABLE_BYTES } from "../vfs/runtime-bridge.js"

const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const module = new WebAssembly.Module(wasm)
declareModuleMemory(module, wasm)
const launch = { worker: "fixture", request: { module, args: [], env: {} } }
const attachShapes = inPlaceAttachShapes({
  hasOwner: true,
  hasTerminalBudget: false,
  needsNotifications: true,
  needsSocketLane: true,
})
const request = { module, attachShapes, sleepControl: true }
const grant = CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES
const vfs = [VFS_LANE_BYTES, VFS_SLOT_TABLE_BYTES, VFS_CELL_BYTES, VFS_CELL_BYTES]
const imageWords = 8 + 4 + 4108
const attach = 65_568 + 4 + NOTIFICATION_STATE_BYTES + 68 * 1024 + 24 + 128 * 1024
const complete =
  grant +
  PARK_LANE_BYTES +
  vfs.reduce((sum, n) => sum + n) +
  imageWords +
  attach +
  SLEEP_CONTROL_BYTES

function fixture(budget: number) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budget),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const host = new SharedMemoryHost(
    reservations,
    (error) => {
      throw error
    },
    { set: setTimeout, clear: clearTimeout },
  )
  const parks = new ThreadParkManager(reservations, () => true)
  const admissions = new WorkerAdmissions(host, parks, () => reservations.sizing.groupShape())
  admissions.open(MainImageAdmissionGate)
  const transport = createWorkerProcessTransport({ capacity: 2 })
  const balances: number[] = []
  reservationUpdates(reservations)!((balance) => balances.push(balance))
  const reserve = (companion?: MainCompanionPlan) =>
    admissions.admitBeforeAttach(transport, "shell", { ...request, companion })
  const lane = 42
  function attachLane() {
    const held = parks.allocate(transport.pid)
    parks.stageForLane(lane, held)
    return vfs.map((length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    )
  }
  const start = () => admissions.forLaunch(transport, "shell", lane, launch, undefined)
  return { admissions, reservations, reserve, transport, balances, attachLane, start, lane }
}

function retire(
  reservations: RuntimeReservations,
  admitted: WorkerAdmission,
  allocated: SharedArrayBuffer[],
) {
  const { memory, claim, execCompletion, threadPark } = admitted.buffers
  allocated.push(memory.buffer, claim.buffer, execCompletion)
  for (const buffer of allocated) reservations.release("control", buffer)
  threadPark.abortUnposted()
  admitted.ticket.abort()
  expect(reservations.snapshot().reservedBytes).toBe(0)
}

test("a cold companion, optional socket, park, sleep control and image controls transfer at the exact budget", async () => {
  const budget = complete + COMPANION_TRANSFER_BYTES
  const { admissions, reservations, reserve, balances, attachLane, start } = fixture(budget)
  const held = await reserve({
    transferBytes: COMPANION_TRANSFER_BYTES,
    reserve: (park) =>
      new CompanionTransferResponder(reservations, park, async () => {
        throw new Error("unexpected companion synthesis")
      }),
  })
  expect(reservations.snapshot().reservedBytes).toBe(budget)
  expect(reservations.snapshot().holders.filter((h) => h.label === "guest-control")).toHaveLength(1)
  const allocated = held.attach(attachLane)
  expect(() => held.attach(attachLane)).toThrow("consumed")
  const admitted = start()
  expect(admitted.buffers.preAttachedVfs).toBe(true)
  expect(admitted.companion).toBeInstanceOf(CompanionTransferResponder)
  expect(admitted.attachHeadroom?.bytes).toBe(bytes(attach + SLEEP_CONTROL_BYTES))
  admitted.attachHeadroom!.consume(() => {
    for (const shape of attachShapes) allocated.push(reservations.buffer("control", shape))
    allocated.push(
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(SLEEP_CONTROL_BYTES) }),
    )
  })
  held.release()
  expect(balances).toEqual([0, budget])
  expect(admissions.active).toBe(false)
  retire(reservations, admitted, allocated)
})

test("a warm companion and a terminal with an existing budget take only their actual shapes", async () => {
  const { admissions, reservations, transport } = fixture(complete)
  const minimal = inPlaceAttachShapes({
    hasOwner: false,
    hasTerminalBudget: true,
    needsSocketLane: false,
    needsNotifications: false,
  })
  const held = await admissions.admitBeforeAttach(transport, "restore", {
    module,
    attachShapes: minimal,
    restore: true,
    sleepControl: false,
    companion: { transferBytes: 0, reserve: () => module },
  })
  expect(reservations.snapshot().reservedBytes).toBe(
    complete - attach - SLEEP_CONTROL_BYTES + 65_568 + 4,
  )
  const before = admissions.gate.externalCapacityEpoch
  admissions.releaseBeforeAttach(transport)
  const releasedEpoch = admissions.gate.externalCapacityEpoch
  expect(releasedEpoch).toBeGreaterThan(before)
  held.release()
  expect(admissions.gate.externalCapacityEpoch).toBe(releasedEpoch)
  expect(reservations.snapshot().reservedBytes).toBe(0)
})

test("one byte short refuses before allocation, including a cold companion and fixed restoration word", async () => {
  const { admissions, transport, reservations, balances } = fixture(
    complete + COMPANION_TRANSFER_BYTES + 3,
  )
  await expect(
    admissions.admitBeforeAttach(transport, "shell", {
      ...request,
      restore: true,
      companion: { transferBytes: COMPANION_TRANSFER_BYTES, reserve: () => module },
    }),
  ).rejects.toBeInstanceOf(SharedMemoryAdmissionError)
  expect(balances).toEqual([0])
  expect(reservations.snapshot().holders).toEqual([])
  expect(admissions.gate.externalCapacityEpoch).toBe(0)
})

test("a pre-resolved exec owns the only ticket and an aborted pre-attach cannot spend it", async () => {
  const { admissions, reserve, transport, reservations, start, lane } = fixture(
    grant + imageWords + PARK_LANE_BYTES,
  )
  const exec = admissions.reserve(transport, "exec", lane, module, undefined, () => undefined)
  const before = reservations.snapshot()
  expect(before.availableBytes).toBe(0)
  ;(await reserve()).release()
  expect(reservations.snapshot()).toEqual(before)
  expect(start().ticket.control.kind).toBe("bounded")
  await exec.release()
  expect(reservations.snapshot().reservedBytes).toBe(0)
  expect(admissions.active).toBe(false)
})

test("a normal spawn transfers the unresolved reservation once when the supervisor supplies the module", async () => {
  const budget = complete + COMPANION_TRANSFER_BYTES
  const { admissions, transport, start, reservations, attachLane, balances } = fixture(budget)
  const held = await admissions.admitBeforeAttach(transport, "shell", {
    attachShapes,
    sleepControl: true,
  })
  expect(reservations.snapshot().reservedBytes).toBe(budget)
  const allocated = held.attach(attachLane)
  const admitted = start()
  expect(balances).toEqual([0, budget, complete])
  held.release()
  admitted.attachHeadroom?.release()
  retire(reservations, admitted, allocated)
})

test("a failed companion allocation unwinds the launch and its staged park without signalling a wake retry", async () => {
  const { admissions, reservations, transport, start, attachLane, lane } = fixture(complete)
  const held = await admissions.admitBeforeAttach(transport, "shell", {
    ...request,
    wake: true,
    companion: {
      transferBytes: 0,
      reserve: () => {
        throw new RangeError("OOM")
      },
    },
  })
  const allocated = held.attach(attachLane)
  expect(start).toThrow("OOM")
  expect(admissions.gate.externalCapacityEpoch).toBe(0)
  expect(admissions.gate.forLaunch(transport)).toBeUndefined()
  held.release()
  for (const buffer of allocated) reservations.release("control", buffer)
  expect(reservations.snapshot().reservedBytes).toBe(PARK_LANE_BYTES)
  const exec = admissions.reserve(transport, "retry", lane, module, undefined, () => undefined)
  const retried = start()
  expect(retried.buffers.preAttachedVfs).toBe(true)
  await exec.release()
  retried.buffers.threadPark.abortUnposted()
  expect(reservations.snapshot().reservedBytes).toBe(0)
})

test("aborting a claimed ticket and releasing unused headroom wake retries only for unrelated work", async () => {
  for (const wake of [true, false]) {
    const { admissions, reservations, transport, start, attachLane } = fixture(complete)
    const held = await admissions.admitBeforeAttach(transport, "shell", { ...request, wake })
    const allocated = held.attach(attachLane)
    const admission = start()
    expect(admissions.gate.externalCapacityEpoch).toBe(0)
    admission.attachHeadroom!.release()
    expect(admissions.gate.externalCapacityEpoch).toBe(wake ? 0 : 1)
    retire(reservations, admission, allocated)
    expect(admissions.gate.externalCapacityEpoch).toBe(wake ? 0 : 2)
    admissions.dispose()
  }
})

test("ordinary launch and teardown work after the runtime closes without constructing a gate", () => {
  const { admissions, reservations, start } = fixture(complete)
  const admitted = start()
  expect(admitted.attachHeadroom).toBeUndefined()
  retire(reservations, admitted, [])
  reservations.dispose()
  admissions.externalRelease()
  admissions.dispose()
  expect(admissions.active).toBe(false)
})
