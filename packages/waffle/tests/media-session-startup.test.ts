import { afterEach, expect, test } from "bun:test"
import { createMediaOwner, claimMediaGrant, type OwnedMediaGrant } from "../browser/media/owner.js"
import { MediaMessageType, MediaServiceMessageType } from "../browser/media/protocol.js"
import { OpenControl, OpenStatus } from "../browser/display/protocol.js"
import {
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
} from "../memory/reservations.js"
import { FakeFinalizer } from "./fixtures/fake-finalizer.js"
import { createInProcessMediaHost, createFakeCodecController } from "./helpers/media-harness.js"

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

function setup(starting?: () => void) {
  const host = createInProcessMediaHost({ env: createFakeCodecController().env })
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(10 * 1024 * 1024),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const finalizer = new FakeFinalizer()
  const reservations = new SharedMemoryLedger(platform, undefined, finalizer.factory).openRuntime(
    platform,
  )
  const held: SharedArrayBuffer[] = []
  const started = Promise.withResolvers<void>()
  const owner = createMediaOwner(() => {}, {
    reservations,
    worker: () => {
      starting?.()
      const worker = host.workerFactory()
      const post = worker.postMessage.bind(worker)
      worker.postMessage = (message) => {
        if (message.type === MediaServiceMessageType.BOOTSTRAP) held.push(message.readers)
        if (message.type === MediaServiceMessageType.OPEN)
          held.push(message.shared.uploadArena, message.shared.downloadArena)
        post(message)
        started.resolve()
      }
      return worker as unknown as Worker
    },
  })
  cleanup.push(
    () => reservations.dispose(),
    () => owner.dispose(),
  )
  return { owner, host, held, reservations, finalizer, started: started.promise }
}

function open(grant: OwnedMediaGrant) {
  const { port, shared, claimToken } = grant.connection
  const control = new Int32Array(shared.control)
  Atomics.store(control, OpenControl.claim, claimToken)
  port.postMessage({ type: MediaMessageType.OPEN, id: shared.id })
  cleanup.push(() => port.close())
  return control
}

async function retire(grant: OwnedMediaGrant) {
  grant.dispose()
  await grant.retired()
  grant.settleGuestStop({ everPosted: true, guestProven: true, exposed: false })
}

test("a custom media Worker keeps its posted buffers charged through collection", async () => {
  const { owner, held, reservations, finalizer, started } = setup()
  const session = owner.publicMedia.createMediaSession()
  const unused = claimMediaGrant(session.grant())
  unused.connection.port.close()
  await retire(unused)
  expect(reservations.snapshot().reservedBytes).toBe(0)

  const grant = claimMediaGrant(session.grant())
  const control = open(grant)
  await started
  await Atomics.waitAsync(control, OpenControl.status, OpenStatus.pending, 10_000).value
  expect(Atomics.load(control, OpenControl.status)).toBe(OpenStatus.open)
  await retire(grant)
  expect(grant.serviceProven()).toBe(true)
  expect(held).toHaveLength(3)
  const retained = held.reduce((total, buffer) => total + buffer.byteLength, 0)
  expect(reservations.snapshot().reservedBytes).toBeGreaterThanOrEqual(retained)
  expect(() => session.grant()).toThrow(SharedMemoryAdmissionError)
  await owner.dispose()
  expect(reservations.snapshot().reservedBytes).toBeGreaterThanOrEqual(retained)
  held.length = 0
  finalizer.fireAll()
  expect(reservations.snapshot()).toMatchObject({ reservedBytes: 0, debtBytes: 0 })
})

test.each(["session", "owner"])(
  "disposing the %s from the Worker factory prevents OPEN",
  async (target) => {
    const { owner, host, started } = setup(() => {
      if (target === "session") session.dispose()
      else void owner.dispose()
    })
    const session = owner.publicMedia.createMediaSession()
    const grant = claimMediaGrant(session.grant())
    open(grant)
    await started
    await retire(grant)
    await owner.dispose()
    expect(host.events).not.toContain("to-worker:open")
    expect(host.terminatedCount()).toBe(1)
    expect(owner.retained()).toBe(false)
  },
)

test("session options are captured before a command can issue a grant", async () => {
  const { owner } = setup()
  let reads = 0
  const session = owner.publicMedia.createMediaSession({
    get commandBytes() {
      if (++reads > 1) throw new Error("late read")
      return 4096
    },
  })
  expect(reads).toBe(1)
  for (let i = 0; i < 2; i++) {
    const grant = session.grant()
    grant.dispose()
    await grant.retired()
  }
  expect(reads).toBe(1)
})
