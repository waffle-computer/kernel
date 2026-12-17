import { afterEach, expect, jest, test } from "bun:test"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { attachOpfsIoWorkerPort } from "../vfs/diskfs/opfs-io-worker.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import {
  DEFAULT_HANDOFF_TIMEOUT_MS,
  OpfsMessage,
  OPFS_QUEUE_WAIT_MS,
} from "../vfs/diskfs/opfs-messages.js"
import { Errno } from "../vfs/errno.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { createOpfsWorkspacesApi } from "../vfs/public/browser-workspaces.js"
import { WorkerLifetimeType, type HoldWorkerLifetime } from "../core/worker-exit-lock.js"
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
    handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
    dirName: "volume",
    incarnation: 1,
  })
  return { host, owner, worker, disk, lease }
}

/** Lets every task and microtask queued now run, a few rounds over. */
async function settle(rounds = 10): Promise<void> {
  for (let round = 0; round < rounds; round++) await Bun.sleep(0)
}

function observed<T>(result: Promise<T>) {
  let settled = false
  const mark = () => {
    settled = true
  }
  result.then(mark, mark)
  return { result, settled: () => settled }
}

/** `owner`'s stopping Worker keeps every handle until it exits; `peer` waits for them, then gets them. */
async function expectGrantOnExit(
  host: OpfsIoHost,
  worker: TestOpfsWorker,
  owner: ReturnType<typeof borrower>,
  peer: ReturnType<typeof borrower>,
): Promise<void> {
  worker.delayExit = true
  const retired = owner.stop(false)
  const opening = observed(peer.open())
  try {
    await settle()
    expect(opening.settled()).toBe(false)
    expect(host.reservedHandles).toBe(4)
  } finally {
    worker.exit()
    await retired
  }
  expect((await opening.result).maxHandles).toBe(4)
}

/** Locks that grant the owner its anchors, until `steal` takes them all. */
function stealableLocks() {
  const stolen = Promise.withResolvers<never>()
  stolen.promise.catch(() => {})
  const never = new Promise<never>(() => {})
  const request = (name: string, _options: LockOptions, granted: (lock: Lock) => unknown) => {
    if (!name.includes("-anchor-")) return never
    void granted({ name, mode: "exclusive" })
    return stolen.promise
  }
  const locks = { request, query: () => never } as unknown as LockManager
  return { locks, steal: () => stolen.reject(new DOMException("stolen", "AbortError")) }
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

test("a throwing close during trim keeps the full grant until exit", async () => {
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
  expect(await rejection(peer.open())).toMatchObject({ errno: Errno.EMFILE })
  expect(closed).toEqual(["e0"])
  await expectGrantOnExit(host, worker, owner, peer)
})

test("a disk close leaves every handle to the Worker, whose proven exit returns the grant", async () => {
  const closed: string[] = []
  const { disk, host, worker, owner } = await volume(4, {
    close(name) {
      closed.push(name)
    },
  })
  await disk.provisionExtent(0)
  await disk.provisionExtent(1)
  const reading = disk.readMeta(0, new Uint8Array(BLOCK_SIZE))
  await disk.close()
  expect(await rejection(reading)).toMatchObject({ errno: Errno.EIO })
  expect(await rejection(disk.readMeta(0, new Uint8Array(BLOCK_SIZE)))).toMatchObject({
    errno: Errno.EIO,
  })
  expect(closed).toEqual([])
  await expectGrantOnExit(host, worker, owner, borrower(host))
})

test("a catalog write returns its permit while a grant waits for a stopping Worker", async () => {
  const host = new OpfsIoHost(4)
  const worker = new TestOpfsWorker()
  const owner = borrower(host, () => worker.asWorker())
  await owner.open()
  worker.delayExit = true
  const opening = await host.withCatalogHandle(async () => {
    void owner.stop(false)
    const waiting = observed(borrower(host).open())
    await settle()
    return waiting
  })
  expect(opening.settled()).toBe(false)
  expect(host.reservedHandles).toBe(3)
  // Another write finds the permit free.
  await host.withCatalogHandle(async () => {})
  worker.exit()
  expect((await opening.result).maxHandles).toBe(4)
})

test("a catalog write waits for a stopping Worker's handles", async () => {
  const host = new OpfsIoHost(2)
  const worker = new TestOpfsWorker()
  const owner = borrower(host, () => worker.asWorker())
  await owner.open()
  worker.delayExit = true
  void owner.stop(false)
  const writing = observed(host.withCatalogHandle(async () => host.reservedHandles))
  await settle()
  expect(writing.settled()).toBe(false)
  worker.exit()
  expect(await writing.result).toBe(1)
})

test("a Worker that does not exit in the handoff budget fails the request, and keeps its handles", async () => {
  const host = new OpfsIoHost(4, OPFS_QUEUE_WAIT_MS, 20)
  const worker = new TestOpfsWorker()
  const owner = borrower(host, () => worker.asWorker())
  await owner.open()
  worker.delayExit = true
  const retired = owner.stop(false)
  expect(await rejection(borrower(host).open())).toMatchObject({ errno: Errno.EMFILE })
  expect(host.reservedHandles).toBe(4)
  worker.exit()
  await retired
  expect(host.reservedHandles).toBe(0)
})

test("a request stops waiting once the exit can no longer be proven", async () => {
  const { locks, steal } = stealableLocks()
  const host = new OpfsIoHost(4)
  const worker = new TestOpfsWorker()
  const post = worker.postMessage.bind(worker)
  const opfsIo = () => {
    worker.postMessage = (message: Parameters<typeof post>[0] | HoldWorkerLifetime) => {
      if (!("arm" in message)) return post(message)
      const data = { type: WorkerLifetimeType.REPORT, name: message.arm.exit, client: "io" }
      queueMicrotask(() => worker.dispatchEvent(new MessageEvent("message", { data })))
    }
    return worker.asWorker()
  }
  const owner = host.owner({ opfsIo, locks })
  await owner.open()
  worker.delayExit = true
  const retired = rejection(owner.stop(false) as Promise<void>)
  const opening = observed(rejection(borrower(host).open()))
  await settle()
  expect(opening.settled()).toBe(false)
  steal()
  // Bun's test deadline is shorter than the handoff budget this request would otherwise spend.
  expect(await opening.result).toMatchObject({ errno: Errno.EMFILE })
  expect(String(await retired)).toContain("exit is unproven")
  expect(host.reservedHandles).toBe(4)
  // Those handles never come back, so nobody waits for them again.
  expect(await rejection(borrower(host).open())).toMatchObject({ errno: Errno.EMFILE })
})

test("workspaces created together wait for each other's stopping Workers", async () => {
  withBrowserStorage()
  const host = new OpfsIoHost()
  const opfsIo = () => {
    const worker = new TestOpfsWorker()
    worker.delayExit = true
    void worker.stopping.promise.then(() => setTimeout(() => worker.exit(), 5))
    return worker.asWorker()
  }
  const api = createOpfsWorkspacesApi({ opfsHost: host, opfsSource: { opfsIo } })
  const names = ["one", "two", "three"]
  const created = await Promise.all(names.map((name) => api.create({ name })))
  expect(created.map((info) => info.name)).toEqual(names)
  expect(host.reservedHandles).toBe(0)
})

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

test("an owner with a smaller limit trims its own grant before borrowing again", async () => {
  const host = new OpfsIoHost(12)
  const peer = borrower(host)
  await peer.open(8)
  const owner = host.owner({ opfsIo: testOpfsWorker, limit: 4 })
  cleanup.push(() => owner.stop(false))
  expect((await owner.open()).maxHandles).toBe(4)
  expect((await owner.open()).maxHandles).toBe(2)
  expect(owner.reservedHandles).toBe(4)
  expect(peer.reservedHandles).toBe(8)
  expect(await rejection(owner.open())).toMatchObject({ errno: Errno.EMFILE })
  expect(peer.reservedHandles).toBe(8)
})

test("an invalid trim is answered and a valid trim can precede OPEN", async () => {
  const io = new MessageChannel()
  const trims = new MessageChannel()
  cleanup.push(() => {
    for (const channel of [io, trims]) {
      channel.port1.close()
      channel.port2.close()
    }
  })
  attachOpfsIoWorkerPort(io.port2, trims.port2)
  const trim = (newCap: number) => {
    const reply = Promise.withResolvers<boolean>()
    trims.port1.onmessage = ({ data }: MessageEvent<boolean>) => reply.resolve(data)
    trims.port1.postMessage({ type: OpfsMessage.TRIM_HANDLES, newCap })
    return reply.promise
  }
  expect(await trim(1)).toBe(false)
  expect(await trim(65)).toBe(false)
  expect(await trim(2)).toBe(true)
})

test.each(["faulted", "closed"])(
  "trim returns without a fault receipt or the queue deadline for a volume in state %s",
  async (state) => {
    const { disk, worker, owner, host, lease } = await volume(4, {
      flush() {
        if (state === "faulted") throw new Error("failed to flush")
      },
    })
    if (state === "faulted") {
      expect(await rejection(disk.provisionExtent(0))).toMatchObject({ errno: Errno.EIO })
      expect(disk.faulted).toBe(true)
    }
    if (state === "closed") await disk.close()
    const notices: unknown[] = []
    lease.opfsPort.onmessage = (event) => notices.push(event.data)
    // No receipt and no timer advancement. Both queued requests must still settle.
    jest.useFakeTimers()
    const peer = borrower(host)
    const grant = rejection(peer.open())
    const catalog = rejection(host.withCatalogHandle(async () => {}))
    expect(await grant).toMatchObject({ errno: Errno.EMFILE })
    expect(await catalog).toMatchObject({ errno: Errno.EMFILE })
    expect(notices).toEqual([])
    expect(worker.terminated).toBe(false)
    await owner.stop(false)
    expect((await peer.open()).maxHandles).toBe(4)
  },
)

test("disconnect refuses a queued trim even when earlier I/O is stalled", async () => {
  const { disk, lease, host, worker } = await volume(4)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const engine = worker.engine!
  const original = engine.handle.bind(engine)
  engine.handle = async (request) => {
    entered.resolve()
    await resume.promise
    return original(request)
  }
  const read = rejection(disk.readMeta(0, new Uint8Array(BLOCK_SIZE)))
  try {
    await entered.promise
    jest.useFakeTimers()
    const queued = nextMessage(worker.trims!)
    const grant = rejection(borrower(host).open())
    await queued
    lease.opfsPort.close()
    expect(await grant).toMatchObject({ errno: Errno.EMFILE })
    expect(host.reservedHandles).toBe(4)
  } finally {
    disk.fail(new Error("disconnected"))
    resume.resolve()
    await read
  }
})

test("a disconnected disk cannot leave a dirty trim waiting for a fault receipt", async () => {
  let dirty = false
  const { disk, host, lease, worker } = await volume(4, {
    flush() {
      if (dirty) throw new Error("failed to flush")
    },
  })
  await disk.provisionExtent(0)
  await disk.write({ extent: 0, block: 0 }, new Uint8Array(BLOCK_SIZE))
  await disk.provisionExtent(1)
  dirty = true
  const notified = nextMessage(lease.opfsPort)
  lease.opfsPort.onmessage = null
  lease.opfsPort.start()
  jest.useFakeTimers()
  const grant = rejection(borrower(host).open())
  await notified
  lease.opfsPort.close()
  expect(await grant).toMatchObject({ errno: Errno.EMFILE })
  expect(worker.terminated).toBe(false)
  expect(host.reservedHandles).toBe(4)
})

test("a failed retirement retry still tries its peers and observes late shutdown failure", async () => {
  const host = new OpfsIoHost(4)
  class RefusingWorker extends TestOpfsWorker {
    attempts = 0
    constructor(private readonly failures: number) {
      super()
    }
    override terminate(): void {
      if (++this.attempts <= this.failures) throw new Error("stop failed")
      super.terminate()
    }
  }
  const first = new RefusingWorker(2)
  const second = new RefusingWorker(1)
  const workers = [first, second]
  const owner = borrower(host, () => workers.shift()!.asWorker())
  const one = await owner.open()
  const two = await owner.open()
  owner.reject(one.leaseId)
  owner.reject(two.leaseId)
  const shutdown = Promise.withResolvers<void>()
  expect(await rejection(owner.join(shutdown.promise))).toMatchObject({ message: "stop failed" })
  expect([first.attempts, second.attempts]).toEqual([2, 2])
  shutdown.reject(new Error("kernel stopped after join failed"))
  await owner.join(first.stopping.promise)
  expect([first.attempts, second.attempts]).toEqual([3, 2])
  expect(host.reservedHandles).toBe(0)
})
