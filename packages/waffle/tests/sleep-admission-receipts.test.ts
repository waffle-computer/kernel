import { expect, test } from "bun:test"
import type { AdmittedLaunchReservation } from "../browser/process-broker/sleep/admission.js"
import { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js"
import { ThreadParkManager } from "../browser/process-broker/threads/park.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import {
  armDirectoryStampUnit,
  createDirectoryLifetime,
  stampDirectoryAdmission,
} from "../proc/directory.js"
import type { RestorePayload } from "../proc/owner/service-messages.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { guestRequest, spawnableFilesystem } from "./owner-page-helpers.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

function fixture(failAttach = false) {
  const template = createTestVfsIdentity()
  const reservations = new SharedMemoryLedger(defaultSharedMemoryPlatform).openRuntime(
    defaultSharedMemoryPlatform,
  )
  const parks = new ThreadParkManager(reservations, () => true)
  const exited: number[] = []
  const events: string[] = []
  const entered = Promise.withResolvers<boolean>()
  const allow = Promise.withResolvers<AdmittedLaunchReservation>()
  const filesystem = spawnableFilesystem(
    {
      connect() {
        throw new Error("unexpected connection")
      },
      async quiesce() {},
      revoke() {},
      reap() {},
    },
    {
      exited,
      attach() {
        events.push("vfs")
        if (failAttach) throw new Error("vfs refused")
      },
    },
  )
  const receipts = new SpawnReceipts({
    filesystem,
    template: () => template,
    open: () => true,
    allocateLifetime: createDirectoryLifetime,
    admitBeforeAttach(_transport, _payload, restore) {
      entered.resolve(restore)
      return allow.promise
    },
    allocateThreadPark(pid) {
      events.push("park")
      return parks.allocate(pid)
    },
    async admit(_transport, _request, receipt) {
      await receipt.attached
      await receipt.rollback()
    },
    rollback: (_pid, staged) => staged.rollback(),
    join: async () => undefined,
    bindPipe() {
      throw new Error("unexpected bind")
    },
    executableName: (_pid, executable) => executable,
    async admitPresetOutcome() {},
    handedOut: () => false,
    registered: () => false,
    remembers: () => false,
    releasePipe() {},
    releaseTtyTransfer() {},
    report(error) {
      throw error
    },
  })
  const transport = createWorkerProcessTransport({ capacity: 2 })
  const payload: RestorePayload = {
    kind: "spawn",
    sourceImage: 1,
    root: 1,
    transport,
    id: 1,
    attachment: false,
    request: guestRequest,
    contextKey: 41,
    cloned: false,
    parentContextKey: template.contextKey,
    parentCaller: template.caller,
  }
  function spawn() {
    stampDirectoryAdmission(transport.directory)
    const stamp = armDirectoryStampUnit(transport.directory, transport.slot, transport.pid)
    receipts.receive({ ...payload, stamp })
    return receipts.admitted(transport.pid)
  }
  function proceed() {
    let released = false
    allow.resolve({
      attach(create) {
        events.push("transfer")
        return create()
      },
      release() {
        if (!released) events.push("release")
        released = true
      },
    })
  }
  return {
    events,
    exited,
    entered: entered.promise,
    spawn,
    proceed,
    reservations,
    refuse: allow.reject,
    restore: () => receipts.prepareRestore(payload),
  }
}

test("spawn creates no park or VFS backing while admission is waiting, then transfers exactly once", async () => {
  const fixtureState = fixture()
  const settled = fixtureState.spawn()
  expect(await fixtureState.entered).toBe(false)
  expect(fixtureState.events).toEqual([])
  fixtureState.proceed()
  await settled
  expect(fixtureState.events).toEqual(["transfer", "park", "vfs", "release"])
  expect(fixtureState.exited).toEqual([41])
  expect(fixtureState.reservations.snapshot().reservedBytes).toBe(0)
})

test("restore holds admission through VFS attach and releases it on cancellation before launch", async () => {
  const { events, exited, entered, restore, proceed, reservations } = fixture()
  const preparation = restore()
  expect(await entered).toBe(true)
  expect(events).toEqual([])
  proceed()
  const prepared = await preparation
  expect(events).toEqual(["transfer", "park", "vfs"])
  await prepared.rollback()
  expect(events.at(-1)).toBe("release")
  expect(exited).toEqual([41])
  expect(reservations.snapshot().reservedBytes).toBe(0)
})

test("admission refusal exits the unattached kernel context without allocating or publishing a lane", async () => {
  const { events, exited, entered, spawn, refuse } = fixture()
  const settled = spawn()
  await entered
  refuse(new RangeError("no room"))
  await settled
  expect(events).toEqual([])
  expect(exited).toEqual([41])
})

test("a restore VFS rejection releases its admission and park, and exits the context once", async () => {
  const { events, entered, exited, restore, proceed, reservations } = fixture(true)
  const preparing = restore()
  await entered
  proceed()
  await expect(preparing).rejects.toThrow("vfs refused")
  expect(events).toEqual(["transfer", "park", "vfs", "release"])
  expect(exited).toEqual([41])
  expect(reservations.snapshot().reservedBytes).toBe(0)
})
