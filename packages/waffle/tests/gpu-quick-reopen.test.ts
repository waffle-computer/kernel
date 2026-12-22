import { afterEach, expect, test } from "bun:test"
import { installCommandGraphics } from "../browser/process-broker/graphics-launch.js"
import type { WorkerProcessTransport } from "../proc/worker-client.js"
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
import {
  ServiceMessageType,
  type DisplayServiceReply,
} from "../browser/display/service-protocol.js"
import { bindGrantSharedOpen } from "../browser/display/threaded-grant.js"
import * as gpu from "../browser/gpu/service.js"
import type { DisplayGpuClient } from "../runtime.js"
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

function primary({ display, enroll }: ReturnType<typeof setup>) {
  const clients: DisplayGpuClient[] = []
  const endedBefore: boolean[] = []
  const session = display.createGraphicsSession((client) => {
    endedBefore.push(clients.every((previous) => previous.signal.aborted))
    clients.push(client)
  })
  const command = installCommandGraphics({} as WorkerProcessTransport, session, display)
  const launch = command.session.launch({
    pid: 7,
    generation: 1,
    signal: command.signal,
    active: () => !command.signal.aborted,
  })
  cleanups.push(() => session.revoke())
  return { clients, endedBefore, session, guest: enroll(launch) }
}

/** The outcome of an open, once the page or the service has decided it. */
async function settled(open: GraphicsOpen): Promise<number> {
  const control = new Int32Array(open.control)
  while (Atomics.load(control, OpenControl.status) === OpenStatus.pending)
    await Atomics.waitAsync(control, OpenControl.status, OpenStatus.pending).value
  return Atomics.load(control, OpenControl.status)
}

/** Keeps the service's `closed` replies from the page until the returned function delivers them. */
function withholdClosed(worker: Worker): () => number {
  const deliver = worker.onmessage!
  const withheld: MessageEvent<DisplayServiceReply>[] = []
  worker.onmessage = (event: MessageEvent<DisplayServiceReply>) => {
    if (event.data.type === ServiceMessageType.closed) withheld.push(event)
    else deliver.call(worker, event)
  }
  return () => {
    worker.onmessage = deliver
    for (const event of withheld) deliver.call(worker, event)
    return withheld.length
  }
}

test("a primary connection reopens right after its close, and the old client ends first", async () => {
  const rig = setup()
  const { guest, clients, endedBefore } = primary(rig)
  expect(await guest.open(graphicsOpen(1))).toBe(OpenStatus.open)
  guest.close(1)
  expect(await guest.open(graphicsOpen(2))).toBe(OpenStatus.open)
  expect(clients).toHaveLength(2)
  expect(endedBefore).toEqual([true, true])
  expect(clients[1]!.signal.aborted).toBe(false)
  expect(rig.connections()).toBe(1)
})

test("a primary connection still admits one open at a time", async () => {
  const rig = setup()
  const { guest, clients } = primary(rig)
  expect(await guest.open(graphicsOpen(1))).toBe(OpenStatus.open)
  expect(await guest.open(graphicsOpen(2))).toBe(GPU_ERRNO.invalid)
  guest.close(2)
  expect(await guest.open(graphicsOpen(3))).toBe(GPU_ERRNO.invalid)
  expect(clients).toHaveLength(1)
})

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

test("a fast open and close loop leaves nothing on record", async () => {
  const rig = setup()
  const { guest, clients, session } = primary(rig)
  const opens = Array.from({ length: 200 }, (_, index) => graphicsOpen(index + 1))
  for (const open of opens) {
    expect(await guest.open(open)).toBe(OpenStatus.open)
    guest.close(open.id)
  }
  const last = graphicsOpen(opens.length + 1)
  expect(await guest.open(last)).toBe(OpenStatus.open)
  expect(clients).toHaveLength(opens.length + 1)
  // Revocation settles every open still on record, so a forgotten one keeps this mark.
  for (const open of opens)
    Atomics.store(new Int32Array(open.control), OpenControl.status, OpenStatus.pending)
  session.revoke()
  expect(Atomics.load(new Int32Array(last.control), OpenControl.status)).toBe(GPU_ERRNO.terminal)
  const statuses = opens.map((open) =>
    Atomics.load(new Int32Array(open.control), OpenControl.status),
  )
  expect(new Set(statuses)).toEqual(new Set([OpenStatus.pending]))
})

test("closed connections the service has not reported yet are bounded, and make room again", async () => {
  const rig = setup()
  const { guest, clients } = primary(rig)
  expect(await guest.open(graphicsOpen(1))).toBe(OpenStatus.open)
  guest.close(1)
  const release = withholdClosed(rig.bridge.worker)
  const outcomes: number[] = []
  for (let id = 2; id <= 100; id++) {
    outcomes.push(await guest.open(graphicsOpen(id)))
    guest.close(id)
  }
  const admitted = outcomes.filter((status) => status === OpenStatus.open).length
  // The first connection is also still on record.
  expect(1 + admitted).toBe(2 * GPU_CONNECTION_LIMIT)
  expect(outcomes.slice(admitted)).toEqual(
    Array<number>(outcomes.length - admitted).fill(GPU_ERRNO.invalid),
  )
  expect(release()).toBeGreaterThan(0)
  expect(await guest.open(graphicsOpen(101))).toBe(OpenStatus.open)
  expect(clients).toHaveLength(1 + admitted + 1)
})
