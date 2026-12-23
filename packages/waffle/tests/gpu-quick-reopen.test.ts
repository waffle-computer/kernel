import { afterEach, expect, test } from "bun:test"
import { createDisplayOwner } from "../browser/display/owner.js"
import {
  GPU_CONNECTION_LIMIT,
  GPU_ERRNO,
  GraphicsMessage,
  OpenClaim,
  OpenControl,
  OpenStatus,
  type GraphicsGrant,
  type GraphicsOpen,
} from "../browser/display/protocol.js"
import { ServiceMessageType } from "../browser/display/service-protocol.js"
import { bindGrantSharedOpen } from "../browser/display/threaded-grant.js"
import * as gpu from "../browser/gpu/service.js"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "./fixtures/display/mock-display.js"
import { graphicsOpen } from "./fixtures/gpu/core-fixture.js"
import { enrollGraphics } from "./fixtures/gpu/service-access.js"

// The page forwards a guest's close and hears back from the service later. An open that follows
// the close at once must not be refused for the connection that is already closed.

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function setup() {
  mockDomEnvironment(cleanups)
  const bridge = createInProcessDisplayWorker({ root: {}, gpu })
  const owner = createDisplayOwner(() => {}, {
    commandBytes: 4096,
    completionBytes: 4096,
    worker: () => bridge.worker,
  })
  cleanups.push(() => owner.dispose())
  const enroll = (grant: GraphicsGrant) => {
    enrollGraphics(grant)
    const { port } = grant.connection
    cleanups.push(() => port.close())
    return {
      open(open: GraphicsOpen) {
        port.postMessage(open)
        return settled(open)
      },
      close: (id: number) => port.postMessage({ type: GraphicsMessage.CLOSE, id }),
    }
  }
  const connections = () => bridge.service()!.snapshot().connections
  return { bridge, display: owner.display, enroll, connections }
}

/** The outcome of an open, once the page or the service has decided it. */
async function settled(open: GraphicsOpen): Promise<number> {
  const control = new Int32Array(open.control)
  while (Atomics.load(control, OpenControl.status) === OpenStatus.pending)
    await Atomics.waitAsync(control, OpenControl.status, OpenStatus.pending).value
  return Atomics.load(control, OpenControl.status)
}

test("a full grant admits one open for each close, and no more", async () => {
  const rig = setup()
  const guest = rig.enroll(rig.display.grant({ gpu: true, surfaces: [] }))
  for (let id = 1; id <= GPU_CONNECTION_LIMIT; id++)
    expect(await guest.open(graphicsOpen(id))).toBe(OpenStatus.open)
  expect(await guest.open(graphicsOpen(20))).toBe(GPU_ERRNO.invalid)
  guest.close(1)
  guest.close(1)
  expect(await guest.open(graphicsOpen(21))).toBe(OpenStatus.open)
  expect(await guest.open(graphicsOpen(22))).toBe(GPU_ERRNO.invalid)
  expect(rig.connections()).toBe(GPU_CONNECTION_LIMIT)
})

test("a shared open is admitted once, also when it is sent again right after its close", async () => {
  const rig = setup()
  const { bridge } = rig
  const grant = rig.display.grant({ gpu: true, surfaces: [] })
  const shared = graphicsOpen(1)
  const control = new Int32Array(shared.control)
  bindGrantSharedOpen(grant, shared)
  const guest = rig.enroll(grant)
  Atomics.store(control, OpenControl.claim, OpenClaim.opening)
  expect(await guest.open(shared)).toBe(OpenStatus.open)
  guest.close(shared.id)
  expect(await guest.open(graphicsOpen(2))).toBe(GPU_ERRNO.invalid)
  // The same envelope again, as a thread that lost the race with the close would send it.
  Atomics.store(control, OpenControl.status, OpenStatus.pending)
  expect(await guest.open(shared)).toBeLessThan(OpenStatus.pending)
  const closed = bridge.replies.filter((reply) => reply.type === ServiceMessageType.closed)
  expect(closed).toHaveLength(1)
  expect(rig.connections()).toBe(0)
})
