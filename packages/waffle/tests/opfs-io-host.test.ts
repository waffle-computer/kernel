import { afterEach, expect, jest, test } from "bun:test"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import { OpfsMessage, OPFS_QUEUE_WAIT_MS } from "../vfs/diskfs/opfs-messages.js"
import { Errno } from "../vfs/errno.js"
import { DEFAULT_TAKEOVER_GRACE_MS } from "../vfs/ownership/takeover.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { OpfsIoHost } from "../vfs/worker/opfs-io-host.js"
import { FakeOpfsDirectory } from "./fixtures/fake-opfs.js"
import { TestOpfsWorker, testOpfsWorker } from "./fixtures/opfs-worker.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"

afterEach(() => {
  jest.useRealTimers()
})
const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)

function borrower(host: OpfsIoHost, opfsIo = testOpfsWorker) {
  const owner = host.owner({ opfsIo })
  cleanup.push(() => owner.stop(false))
  return owner
}

async function volume(
  limit: number,
  hooks: ConstructorParameters<typeof FakeOpfsDirectory>[0] = {},
) {
  withBrowserStorage()
  const root = new FakeOpfsDirectory(hooks)
  Object.defineProperty(navigator, "storage", {
    value: { getDirectory: async () => root },
    configurable: true,
  })
  const host = new OpfsIoHost(limit)
  const worker = new TestOpfsWorker()
  const owner = borrower(host, () => worker.asWorker())
  const lease = await owner.open()
  const disk = await OpfsExtentDisk.open({
    port: lease.opfsPort,
    maxHandles: lease.maxHandles,
    dirName: "volume",
    incarnation: 1,
  })
  return { host, owner, worker, disk, lease }
}

test("two handles admit one volume and no catalog write", async () => {
  const host = new OpfsIoHost(2)
  const owner = borrower(host)
  expect((await owner.open()).maxHandles).toBe(2)
  expect(await rejection(owner.open())).toMatchObject({ errno: Errno.EMFILE })
  expect(await rejection(host.withCatalogHandle(async () => {}))).toMatchObject({
    errno: Errno.EMFILE,
  })
  expect(host.reservedHandles).toBe(2)
})

test("three permits trim to meta plus one extent before lending the catalog handle", async () => {
  const host = new OpfsIoHost(3)
  const owner = borrower(host)
  expect((await owner.open()).maxHandles).toBe(3)
  await host.withCatalogHandle(async () => {
    expect(owner.reservedHandles).toBe(2)
    expect(host.reservedHandles).toBe(3)
    expect(await rejection(owner.open())).toMatchObject({ errno: Errno.EMFILE })
  })
  expect(host.reservedHandles).toBe(2)
})

test.each([4, 32, 64])("racing grants spend each of %i permits once", async (limit) => {
  const host = new OpfsIoHost(limit)
  const owner = borrower(host)
  expect((await owner.open()).maxHandles).toBe(limit)
  const attempts = await Promise.allSettled(Array.from({ length: limit / 2 }, () => owner.open()))
  expect(attempts.filter((item) => item.status === "rejected")).toMatchObject([
    { reason: { errno: Errno.EMFILE } },
  ])
  expect(host.reservedHandles).toBe(limit)
  await owner.stop(false)
  expect((await borrower(host).open()).maxHandles).toBe(limit)
})

test("a dirty trim failure fences the driver before the grant fails", async () => {
  let fail = false
  const { disk, host } = await volume(4, {
    flush(name) {
      if (fail && name === "e1") throw new Error("failed to flush")
    },
  })
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
  await disk.provisionExtent(1)
  await disk.write({ extent: 1, block: 0 }, new Uint8Array(BLOCK_SIZE))
  await disk.provisionExtent(2)
  fail = true
  expect(await rejection(borrower(host).open())).toMatchObject({ errno: Errno.EMFILE })
  expect(disk.faulted).toBe(true)
  expect(await rejection(driver.openFileStage({ mode: 0o644 }))).toMatchObject({ errno: Errno.EIO })
  expect(host.reservedHandles).toBe(4)
  await driver.release()
})

test.each(["during trim", "during close"])(
  "throwing close %s keeps the full grant until exit",
  async (trim) => {
    const closed: string[] = []
    const { disk, host, worker, owner } = await volume(4, {
      close(name) {
        closed.push(name)
        if (name === "e0") throw new Error("close failed")
      },
    })
    await disk.provisionExtent(0)
    await disk.provisionExtent(1)
    const peer = borrower(host)
    if (trim === "during trim")
      expect(await rejection(peer.open())).toMatchObject({ errno: Errno.EMFILE })
    expect(await rejection(disk.close())).toMatchObject({ errno: Errno.EIO })
    expect(closed).toEqual(["e0", "e1", "meta"])
    expect(disk.handlesClosed).toBe(false)
    worker.delayExit = true
    const retired = owner.stop(false)
    try {
      expect(await rejection(peer.open())).toMatchObject({ errno: Errno.EMFILE })
      expect(host.reservedHandles).toBe(4)
    } finally {
      worker.exit()
      await retired
    }
    expect((await peer.open()).maxHandles).toBe(4)
  },
)

test("a failed stop cannot be trimmed before the retry proves exit", async () => {
  const host = new OpfsIoHost(4)
  const worker = new TestOpfsWorker()
  const stop = worker.terminate.bind(worker)
  worker.terminate = () => {
    throw new Error("stop refused")
  }
  const owner = borrower(host, () => worker.asWorker())
  await owner.open()
  expect(() => owner.stop(false)).toThrow("stop refused")
  worker.terminate = stop
  const peer = borrower(host)
  expect(await rejection(peer.open())).toMatchObject({ errno: Errno.EMFILE })
  expect(host.reservedHandles).toBe(4)
  await owner.stop(false)
  expect((await peer.open()).maxHandles).toBe(4)
})

function nextMessage(port: MessagePort): Promise<void> {
  return new Promise((resolve) => port.addEventListener("message", () => resolve(), { once: true }))
}

test("a lost catalog trim reply cannot donate permits to a later request", async () => {
  const { owner, worker, host } = await volume(4)
  const trims = worker.trims!
  const received = nextMessage(trims)
  trims.postMessage = () => {}
  jest.useFakeTimers()
  const pending = host.withCatalogHandle(async () => {})
  await received
  jest.advanceTimersByTime(OPFS_QUEUE_WAIT_MS)
  expect(await rejection(pending)).toMatchObject({ errno: Errno.EMFILE })
  const peer = borrower(host)
  expect(await rejection(peer.open())).toMatchObject({ errno: Errno.EMFILE })
  expect(host.reservedHandles).toBe(4)
  await owner.stop(false)
  expect((await peer.open()).maxHandles).toBe(4)
})

test("the close watchdog waits behind queued I/O and trim, then observes eight-handle chunks", async () => {
  const { disk, host, worker, lease } = await volume(32)
  for (let i = 0; i < 17; i++) await disk.provisionExtent(i)
  const engine = worker.engine!
  const handle = engine.handle.bind(engine)
  const order: string[] = []
  const trim = engine.trim.bind(engine)
  engine.trim = (cap) => {
    order.push("trim")
    return trim(cap)
  }
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  engine.handle = async (req) => {
    entered.resolve()
    await gate.promise
    order.push(req.kind)
    return handle(req)
  }
  const read = disk.readMeta(0, new Uint8Array(BLOCK_SIZE))
  await entered.promise
  const received = nextMessage(worker.trims!)
  const grant = borrower(host).open()
  await received
  const notices: string[] = []
  lease.opfsPort.addEventListener("message", ({ data }) => {
    if (data.type) notices.push(data.type)
  })
  jest.useFakeTimers()
  const closing = disk.close()
  jest.advanceTimersByTime(DEFAULT_TAKEOVER_GRACE_MS + 1)
  gate.resolve()
  await Promise.all([read, grant, closing])
  expect(order).toEqual(["read-meta", "trim", "close"])
  expect(notices).toEqual([OpfsMessage.STARTED, OpfsMessage.PROGRESS, OpfsMessage.PROGRESS])
  expect(disk.handlesClosed).toBe(true)
})

test("an active close whose final answer disappears expires after its last progress", async () => {
  const { disk, worker, lease } = await volume(8)
  for (let i = 0; i < 7; i++) await disk.provisionExtent(i)
  const post = worker.port!.postMessage.bind(worker.port!)
  worker.port!.postMessage = (msg) => {
    if (msg.type) post(msg)
  }
  jest.useFakeTimers()
  const progressed = Promise.withResolvers<void>()
  lease.opfsPort.addEventListener("message", ({ data }) => {
    if (data.type === OpfsMessage.STARTED) jest.advanceTimersByTime(DEFAULT_TAKEOVER_GRACE_MS - 1)
    if (data.type === OpfsMessage.PROGRESS) progressed.resolve()
  })
  let ended = false
  const closing = rejection(disk.close()).finally(() => {
    ended = true
  })
  await progressed.promise
  jest.advanceTimersByTime(DEFAULT_TAKEOVER_GRACE_MS - 1)
  await new Promise<void>((resolve) => queueMicrotask(resolve))
  expect(ended).toBe(false)
  jest.advanceTimersByTime(1)
  expect(await closing).toMatchObject({ message: expect.stringContaining("close timed out") })
  expect(disk.handlesClosed).toBe(false)
})
