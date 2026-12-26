import { afterEach, expect, test } from "bun:test"
import { createDisplayOwner } from "../browser/display/owner.js"
import {
  GPU_CONNECTION_LIMIT,
  GPU_ERRNO,
  OpenControl,
  OpenStatus,
  type GraphicsOpen,
} from "../browser/display/protocol.js"
import * as gpu from "../browser/gpu/service.js"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "./fixtures/display/mock-display.js"
import { graphicsOpen } from "./fixtures/gpu/core-fixture.js"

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
    worker: () => bridge.worker,
  })
  cleanups.push(() => owner.dispose())
  const connections = () => bridge.service()!.snapshot().connections
  return { owner, connections }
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
  const grant = rig.owner.grant()
  const opened = (id: number) => {
    const open = graphicsOpen(id)
    grant.open(open)
    return settled(open)
  }
  for (let id = 1; id <= GPU_CONNECTION_LIMIT; id++) expect(await opened(id)).toBe(OpenStatus.open)
  expect(await opened(20)).toBe(GPU_ERRNO.invalid)
  grant.close(1)
  grant.close(1)
  expect(await opened(21)).toBe(OpenStatus.open)
  expect(await opened(22)).toBe(GPU_ERRNO.invalid)
  expect(rig.connections()).toBe(GPU_CONNECTION_LIMIT)
})
