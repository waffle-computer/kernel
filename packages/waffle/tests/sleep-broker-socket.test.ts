import { expect, test } from "bun:test"
import { SocketLaneManager } from "../browser/process-broker/socket-lanes.js"
import { NET_LANE_BYTES } from "../browser/net/socket-lane-layout.js"
import type { AttachedSocketLaneHandle, KernelSocketRouter } from "../browser/net/socket-router.js"
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { FakeFinalizer } from "./fixtures/fake-finalizer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

const net = new WebAssembly.Module(
  await compileWat("sleep-sockets.wat", '(module (import "runtime_net" "socket" (func)))'),
)

function socketHarness() {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(2 * NET_LANE_BYTES),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const finalizer = new FakeFinalizer()
  const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
  const reservations = ledger.openRuntime(platform)
  const attached = Promise.withResolvers<AttachedSocketLaneHandle>()
  const attaching = Promise.withResolvers<void>()
  const detached = Promise.withResolvers<void>()
  let detachCount = 0
  let busy = true
  const router: Pick<KernelSocketRouter, "attachWorker" | "canSleep"> = {
    attachWorker: () => {
      attaching.resolve()
      return attached.promise
    },
    canSleep: (key) => !busy && key === 28,
  }
  const lanes = new SocketLaneManager({
    reservations,
    activateSocketRouter: async () => router as KernelSocketRouter,
    suspended: () => false,
    report(error) {
      throw error
    },
  })
  const fs = createTestVfsIdentity()
  const transport = createWorkerProcessTransport()
  const hold = lanes.prepare(
    { worker: "unused", request: { module: net, args: [], env: {} } },
    transport,
    fs,
  )!
  lanes.publish(hold, false, fs, 28, {})
  function attach() {
    attached.resolve({
      laneId: 5,
      ownerToken: 9,
      detach() {
        detachCount++
        return detached.promise
      },
    })
  }
  async function dispose() {
    attach()
    detached.resolve()
    await lanes.detach(hold)
    lanes.settleGuest(hold, true)
    hold.guestPort.close()
    reservations.dispose()
  }
  return {
    attach,
    attaching,
    detached,
    lanes,
    hold,
    finalizer,
    ledger,
    dispose,
    idle: () => {
      busy = false
    },
    detachCount: () => detachCount,
  }
}

test("sleep fences an in-flight router attach, refuses active work, and returns a private idle lane after proof", async () => {
  const h = socketHarness()
  try {
    const idle = h.lanes.canSleep(h.hold, 28)
    await h.attaching.promise
    h.attach()
    expect(await idle).toBe(false)
    h.idle()
    expect(await h.lanes.canSleep(h.hold, 28)).toBe(true)
    const retiring = h.lanes.detach(h.hold)
    h.lanes.settleGuest(h.hold, true)
    expect(h.ledger.snapshot().reservedBytes).toBe(NET_LANE_BYTES)
    h.detached.resolve()
    await retiring
    expect(h.detachCount()).toBe(1)
    expect(h.ledger.snapshot().reservedBytes).toBe(0)
  } finally {
    await h.dispose()
  }
})

test("wake rejection while attach is pending joins late detach and retains failed guest proof as debt", async () => {
  const h = socketHarness()
  try {
    await h.attaching.promise
    const retiring = h.lanes.detach(h.hold)
    h.lanes.settleGuest(h.hold, false)
    h.attach()
    h.detached.resolve()
    await retiring
    expect(h.detachCount()).toBe(1)
    h.finalizer.fireAll()
    expect(h.ledger.snapshot().debtBytes).toBe(NET_LANE_BYTES)
  } finally {
    await h.dispose()
  }
})

test("late exposure keeps a proven socket mapping charged until its receipt", async () => {
  const h = socketHarness()
  try {
    h.lanes.exposeAll()
    h.attach()
    h.detached.resolve()
    await h.lanes.detach(h.hold)
    h.lanes.settleGuest(h.hold, true)
    expect(h.ledger.snapshot().reservedBytes).toBe(NET_LANE_BYTES)
    h.finalizer.fireAll()
    expect(h.ledger.snapshot().reservedBytes).toBe(0)
  } finally {
    await h.dispose()
  }
})
