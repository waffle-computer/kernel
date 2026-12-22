import { afterEach, expect, spyOn, test } from "bun:test"
import { retainOwnerSlots } from "../core/control/owner-slots.js"
import { SharedFilesystem, runtimeKernelWorker } from "../browser/shared-fs.js"
import { attachWakeLane, detachSleepContext } from "../browser/shared-fs-sleep.js"
import { FilesystemBuffers } from "../browser/shared-fs-lanes.js"
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import {
  VFS_CELL_BYTES,
  VFS_LANE_BYTES,
  VFS_SLOT_TABLE_BYTES,
  type VfsIdentity,
} from "../vfs/runtime-bridge.js"
import { eventNotifyCapacity } from "../vfs/transport/lane-layout.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { hookKernelRequests, kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function reservations() {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(32 * 1024 * 1024),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const ledger = new SharedMemoryLedger(platform, undefined, () => ({ register() {} }))
  const runtime = ledger.openRuntime(platform)
  cleanups.push(() => runtime.dispose())
  return runtime
}

test("page uses the bounded declaration for the notification table and desktop for standalone", () => {
  const bounded = new FilesystemBuffers(reservations(), false)
  const unbounded = declareSharedMemoryPlatform({ kind: "unbounded" })
  const runtime = new SharedMemoryLedger(unbounded).openRuntime(unbounded)
  cleanups.push(() => runtime.dispose())
  const desktop = new FilesystemBuffers(runtime, false)
  const standalone = new FilesystemBuffers(undefined, false)
  expect(eventNotifyCapacity(standalone.createCoreBackings().eventNotify)).toBe(512)
  expect(eventNotifyCapacity(bounded.createCoreBackings().eventNotify)).toBe(256)
  expect(eventNotifyCapacity(desktop.createCoreBackings().eventNotify)).toBe(512)
  bounded.releaseUnpublished()
  desktop.releaseUnpublished()
})

async function fixture(custom = false) {
  const ledger = reservations()
  const Kernel = kernelWorkerClass()
  const worker = new Kernel()
  const source = () => worker as unknown as Worker
  const fs = new SharedFilesystem(
    { storage: "memory", worker: custom ? source : runtimeKernelWorker(source) },
    undefined,
    ledger,
    custom,
  )
  cleanups.push(() => fs.dispose())
  await fs.ready()
  const initial = fs.createPrivateIdentity()
  fs.connect(initial).port.close()
  await fs.drain()
  return { fs, ledger, initial, worker }
}

const slots = VFS_SLOT_TABLE_BYTES + 2 * VFS_CELL_BYTES
for (const proven of [true, false]) {
  test(`late owner proof (${proven}) belongs only to its old attachment`, async () => {
    const { fs, ledger, initial } = await fixture()
    const before = ledger.snapshot()
    const drop = fs[retainOwnerSlots](initial.contextKey)
    const dormant = await detachSleepContext(initial, true)
    expect(Object.values(dormant).some((v) => v instanceof SharedArrayBuffer)).toBe(false)
    expect(fs.hasPrimaryLanes).toBe(false)
    expect(fs.contextForLane(initial.laneId)).toBeUndefined()
    const wake = await attachWakeLane(dormant, 1)
    const fresh = wake.identity
    expect(fresh.slotTable).not.toBe(initial.slotTable)
    expect(fresh.laneId).not.toBe(initial.laneId)
    const guest = fs.connect(fresh)
    expect(guest.eventNotifySlot).toBe(0)
    guest.port.close()
    const newDrop = fs[retainOwnerSlots](fresh.contextKey)
    const freshCharge = ledger.charge("filesystem-slot-table", fresh.slotTable)!
    const oldCharge = ledger.charge("filesystem-slot-table", initial.slotTable)!
    expect(freshCharge.deferred).toBe(true)
    drop(proven)
    drop(!proven)
    expect(oldCharge.deferred).toBe(false)
    const oldDebt = ledger
      .snapshot()
      .holders.filter((h) => h.state === ChargeState.Debt && h.label.startsWith("filesystem-"))
    expect(oldDebt.reduce((n, h) => n + h.declaredBytes, 0)).toBe(proven ? 0 : slots)
    if (proven) expect(ledger.snapshot().debtBytes).toBe(before.debtBytes)
    expect(freshCharge.deferred).toBe(true)
    await wake.rollback(true)
    expect(freshCharge.deferred).toBe(true)
    newDrop(true)
    expect(freshCharge.deferred).toBe(false)
    expect(
      ledger
        .snapshot()
        .holders.some((h) => h.state === ChargeState.Debt && h.label === "filesystem-root"),
    ).toBe(false)
    const retry = await attachWakeLane(dormant, 2)
    await wake.rollback(false)
    expect(fs.contextForLane(retry.identity.laneId)).toBe(initial.contextKey)
    const again = await detachSleepContext(retry.identity, true)
    expect(again.expectedIncarnation).toBe(dormant.expectedIncarnation)
    await expect(attachWakeLane(again, 2)).rejects.toThrow()
    const third = await attachWakeLane(again, 3)
    await third.rollback(true)
    await fs.exitSpawned(initial.contextKey)
    fs.releaseLanes(dormant)
  })
}

test("late handout flushes old spares and new wake mappings wait for receipts", async () => {
  const { fs, initial, ledger } = await fixture()
  const dormant = await detachSleepContext(initial, true)
  fs.handOutLanes()
  const wake = await attachWakeLane(dormant, 1)
  expect(wake.identity.sab).not.toBe(initial.sab)
  expect(wake.identity.slotTable).not.toBe(initial.slotTable)
  const before = ledger.snapshot()
  await wake.rollback(true)
  const after = ledger.snapshot()
  expect(after.reservedBytes).toBe(before.reservedBytes)
  expect(after.uncollectedBytes).toBe(before.uncollectedBytes)
  expect(after.debtBytes).toBe(before.debtBytes)
  expect(ledger.charge("filesystem-slot-table", wake.identity.slotTable)?.pooled).toBe(false)
})

test("custom kernel keeps mapped lane and table, private cells release independently", async () => {
  const { initial, ledger } = await fixture(true)
  const before = ledger.snapshot()
  const dormant = await detachSleepContext(initial, true)
  expect(ledger.snapshot().reservedBytes).toBe(before.reservedBytes - 2 * VFS_CELL_BYTES)
  const wake = await attachWakeLane(dormant, 1)
  await wake.rollback(false)
  const debt = ledger
    .snapshot()
    .holders.filter((h) => h.state === ChargeState.Debt && h.label.startsWith("filesystem-"))
  expect(debt.reduce((n, h) => n + h.declaredBytes, 0)).toBe(VFS_LANE_BYTES + slots)
})

test("sleep accounts for exactly one idle lane and table, wake reclaims them once", async () => {
  const { ledger, initial } = await fixture()
  const before = ledger.snapshot()
  const dormant = await detachSleepContext(initial, true)
  const asleep = ledger.snapshot()
  const idle = asleep.holders.filter((h) => h.state === ChargeState.Idle)
  expect(idle).toHaveLength(2)
  expect(idle.map((h) => h.declaredBytes)).toEqual(
    expect.arrayContaining([VFS_LANE_BYTES, VFS_SLOT_TABLE_BYTES]),
  )
  expect(asleep.availableBytes! - before.availableBytes!).toBe(2 * VFS_CELL_BYTES)
  expect(asleep.uncollectedBytes - before.uncollectedBytes).toBe(2 * VFS_CELL_BYTES)
  expect(asleep.awaitingReleaseBytes).toBe(before.awaitingReleaseBytes)
  expect(asleep.debtBytes).toBe(before.debtBytes)
  const wake = await attachWakeLane(dormant, 1)
  const awake = ledger.snapshot()
  expect(awake.reservedBytes).toBe(before.reservedBytes)
  expect(awake.holders.some((h) => h.state === ChargeState.Idle)).toBe(false)
  await wake.rollback(true)
})

test("page joins duplicate rollbacks and cannot retry until kernel and park settle", async () => {
  const { fs, worker, initial } = await fixture()
  const dormant = await detachSleepContext(initial, true)
  let released = 0
  const wake = await attachWakeLane(dormant, 1, {
    sab: new SharedArrayBuffer(4),
    release() {
      released++
    },
    expose() {
      throw new Error("unexpected exposure")
    },
    unproven() {
      throw new Error("unexpected debt")
    },
  })
  const gate = Promise.withResolvers<void>()
  const hooks = hookKernelRequests(worker.kernel)
  hooks.onRequest = (req) => {
    if (req.type === KernelRequestType.ROLLBACK_WAKE_LANE) return gate.promise
  }
  const first = wake.rollback(true)
  try {
    expect(wake.rollback(false)).toBe(first)
    await expect(attachWakeLane(dormant, 2)).rejects.toThrow()
    expect(released).toBe(0)
  } finally {
    gate.resolve()
    await first
  }
  expect(released).toBe(1)
  expect(fs.contextForLane(wake.identity.laneId)).toBeUndefined()
  const retry = await attachWakeLane(dormant, 2)
  await retry.rollback(true)
})

test("the kernel Worker serves a preserved cwd, alias and offset on the newly transferred port", async () => {
  const fs = new SharedFilesystem({ storage: "memory" })
  cleanups.push(() => fs.dispose())
  await fs.ready()
  const identity = fs.createPrivateIdentity()
  const initial = fs.connect(identity)
  const guest = new VfsGuestClient({ ...initial, doorbellPort: initial.port })
  let fd: number
  let alias: number
  try {
    fd = await guest.open("/tmp/position", { access: "readwrite", create: true })
    alias = await guest.dup(fd)
    await guest.chdir("/tmp")
    await guest.writev(fd, [new Uint8Array([12, 13, 14])])
  } finally {
    guest.close()
  }
  const dormant = await detachSleepContext(identity, true)
  const wake = await attachWakeLane(dormant, 1)
  const connection = fs.connect(wake.identity)
  const resumed = new VfsGuestClient({ ...connection, doorbellPort: connection.port })
  try {
    expect(new TextDecoder().decode(await resumed.getcwd())).toBe("/tmp")
    expect(await resumed.seek(alias, 0n, "current")).toBe(3n)
    expect(resumed.readSlot(alias)?.descId).toBe(resumed.readSlot(fd)?.descId)
    expect((await resumed.readFile("position")).bytes).toEqual(new Uint8Array([12, 13, 14]))
  } finally {
    resumed.close()
    await fs.reapProcess(wake.identity)
    fs.releaseLanes(wake.identity)
  }
})

test("a provisional guest stop after kernel disposal releases the detached image exactly once", async () => {
  const { fs, initial, ledger } = await fixture()
  const dormant = await detachSleepContext(initial, true)
  const wake = await attachWakeLane(dormant, 1)
  fs.connect(wake.identity).port.close()
  const lane = ledger.charge("filesystem-root", wake.identity.sab)!
  const table = ledger.charge("filesystem-slot-table", wake.identity.slotTable)!
  await fs.dispose()
  expect(lane.deferred).toBe(true)
  expect(table.deferred).toBe(true)
  await wake.rollback(true)
  expect(lane.charged).toBe(false)
  expect(table.charged).toBe(false)
  const after = ledger.snapshot()
  await wake.rollback(false)
  expect(ledger.snapshot().reservedBytes).toBe(after.reservedBytes)
  expect(ledger.snapshot().debtBytes).toBe(after.debtBytes)
})

async function refuseOnce(
  request: "detachSleepContext" | "rollbackWakeLane",
  run: () => Promise<unknown>,
): Promise<void> {
  const refusal = spyOn(VfsWorkerHostClient.prototype, request)
  refusal.mockRejectedValueOnce(new Error("injected refusal"))
  try {
    await expect(run()).rejects.toThrow("injected refusal")
  } finally {
    refusal.mockRestore()
  }
}

/** Refuses the page's request to take a lane back, and returns the identity that held it. */
const refusals = {
  detach: async (initial: VfsIdentity) => {
    await refuseOnce("detachSleepContext", () => detachSleepContext(initial, true))
    return initial
  },
  rollback: async (initial: VfsIdentity) => {
    const wake = await attachWakeLane(await detachSleepContext(initial, true), 1)
    await refuseOnce("rollbackWakeLane", () => wake.rollback(true))
    return wake.identity
  },
}

for (const [name, refuse] of Object.entries(refusals)) {
  test(`a refused ${name} returns its memory once the kernel has stopped`, async () => {
    const { fs, initial, ledger } = await fixture()
    const { debtBytes } = ledger.snapshot()
    const lane = ledger.charge("filesystem-root", (await refuse(initial)).sab)!
    expect(lane.charged).toBe(true)
    expect(ledger.snapshot().debtBytes).toBe(debtBytes)
    await fs.dispose()
    expect(lane.charged).toBe(false)
    expect(ledger.snapshot().debtBytes).toBe(debtBytes)
  })

  test(`a refused ${name} returns its memory when its program exits`, async () => {
    const { fs, initial, ledger } = await fixture()
    const refused = await refuse(initial)
    const dropOwner = fs[retainOwnerSlots](refused.contextKey)
    const lane = ledger.charge("filesystem-root", refused.sab)!
    const table = ledger.charge("filesystem-slot-table", refused.slotTable)!
    expect(lane.pooled).toBe(false)
    await fs.exitSpawned(refused.contextKey)
    await fs.drain()
    expect(lane.pooled).toBe(true)
    expect(table.pooled).toBe(false)
    dropOwner(true)
    expect(table.pooled).toBe(true)
  })

  test(`a refused ${name} keeps a custom kernel's mapping out of the spares`, async () => {
    const { fs, initial, ledger } = await fixture(true)
    const refused = await refuse(initial)
    const lane = ledger.charge("filesystem-root", refused.sab)!
    await fs.exitSpawned(refused.contextKey)
    await fs.drain()
    expect(lane.charged).toBe(true)
    expect(lane.pooled).toBe(false)
  })
}
