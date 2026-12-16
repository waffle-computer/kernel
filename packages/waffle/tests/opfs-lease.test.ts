import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import { DEFAULT_HANDOFF_TIMEOUT_MS } from "../vfs/diskfs/opfs-messages.js"
import { OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import { Errno } from "../vfs/errno.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { lockEligibleDisk } from "../vfs/worker/disk-open.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { VfsError } from "../vfs/runtime-error.js"
import { OpfsIoHost, runtimeOpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import {
  KernelRequestType,
  OpfsLeaseEvent,
  type KernelWorkerRequest,
  type KernelWorkerNotification,
} from "../vfs/worker/protocol.js"
import { catalogMountHarness, diskMount, rejection } from "./fixtures/catalog-mount-harness.js"
import { FakeOpfsDirectory } from "./fixtures/fake-opfs.js"
import { TestOpfsWorker, testOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const { cleanup, releases, withBrowserStorage } = catalogMountHarness(afterEach)

function setup(root = new FakeOpfsDirectory()) {
  const { locks } = withBrowserStorage()
  Object.defineProperty(navigator, "storage", {
    value: { getDirectory: async () => root },
    configurable: true,
  })
  return locks
}

// Catalog-issued OPFS rows use the same eligibility checks as named roots once selected.
const Kernel = kernelWorkerClass({
  host: {
    lockDisk: (workspace, spec, config, signal) =>
      lockEligibleDisk(workspace, { ...spec, backend: "opfs", catalog: false }, config, signal),
  },
})

function filesystem(kernel: InstanceType<typeof Kernel>, opfsIo?: () => Worker) {
  const fs = new SharedFilesystem({ worker: () => kernel as unknown as Worker, opfsIo })
  cleanup.push(() => fs.dispose())
  return fs
}

test("a factory serving a dynamic OPFS request needs a dedicated I/O factory", async () => {
  setup()
  const fs = filesystem(new Kernel())
  await fs.ready()
  expect(await rejection(fs.mounts.mount(diskMount("factory")))).toMatchObject({
    code: "INVALID_VFS_SETTINGS",
    message: expect.stringContaining("workers.opfsIo"),
  })
  expect(fs.ownershipLost).toBe(false)
})

test("a tmpfs root keeps its initial OPFS child until that mount retires", async () => {
  setup()
  const io = new TestOpfsWorker()
  const fs = new SharedFilesystem({
    worker: () => new Kernel() as unknown as Worker,
    opfsIo: () => io.asWorker(),
    storage: "opfs",
    mounts: [{ type: "tmpfs", at: "/" }, diskMount("child")],
  })
  cleanup.push(() => fs.dispose())
  await fs.ready()
  await fs.writeFileDurable("/mnt/file", "one")
  expect(io.terminated).toBe(false)
  await fs.mounts.unmount(fs.mounts.list()[1]!.id)
  await io.stopping.promise
  expect(fs.ownershipLost).toBe(false)
})

test.each([OpfsIoKind.OPEN, OpfsIoKind.PUBLISH_ROOT])(
  "kernel death during %s leaves the independent reader alive",
  async (kind) => {
    setup()
    const reader = new TestOpfsWorker()
    const standalone = runtimeOpfsIoHost.owner({ opfsIo: () => reader.asWorker() })
    cleanup.push(() => standalone.stop(false))
    const lease = await standalone.open()
    const disk = await OpfsExtentDisk.open({
      port: lease.opfsPort,
      maxHandles: lease.maxHandles,
      handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
      dirName: "reader",
      incarnation: 1,
    })
    await disk.provisionExtent(0)
    const bytes = new Uint8Array(BLOCK_SIZE).fill(5)
    await disk.write({ extent: 0, block: 0 }, bytes)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    releases.push(resume.resolve)
    const kernel = new Kernel()
    const io = new TestOpfsWorker()
    const fs = filesystem(kernel, () => io.asWorker())
    const accepted = Promise.withResolvers<void>()
    const deliver = kernel.deliver.bind(kernel)
    kernel.deliver = (message: KernelWorkerNotification) => {
      if (message.type === OpfsLeaseEvent.ACCEPT) accepted.resolve()
      deliver(message)
    }
    const post = io.postMessage.bind(io)
    io.postMessage = (message) => {
      post(message)
      const handle = io.engine!.handle.bind(io.engine)
      io.engine!.handle = async (request) => {
        if (request.kind === kind) {
          entered.resolve()
          await resume.promise
        }
        return handle(request)
      }
    }
    await fs.ready()
    const pending = rejection(fs.mounts.mount(diskMount("lost")))
    await Promise.all([accepted.promise, entered.promise])
    kernel.onerror?.({ message: "kernel died" } as ErrorEvent)
    await io.stopping.promise
    expect(await pending).toBeInstanceOf(Error)
    expect(fs.ownershipLost).toBe(true)
    expect(reader.terminated).toBe(false)
    const result = new Uint8Array(BLOCK_SIZE)
    await disk.read({ extent: 0, block: 0 }, result)
    expect(result).toEqual(bytes)
    await disk.close()
    expect(runtimeOpfsIoHost.reservedHandles).toBe(standalone.reservedHandles)
  },
)

test.each(["cancelled", "undeliverable"])(
  "%s answers retire unaccepted leases and close the endpoints",
  async (mode) => {
    setup()
    const io = new TestOpfsWorker()
    const held = Promise.withResolvers<() => void>()
    let ports: MessagePort[] = []
    class Delayed extends Kernel {
      override postMessage(message: KernelWorkerRequest): void {
        if (
          message.type !== KernelRequestType.ANSWER_PAGE_REQUEST ||
          !message.answer.ok ||
          !message.answer.transfer
        )
          return super.postMessage(message)
        ports = message.answer.transfer
        if (mode === "undeliverable") throw new DOMException("could not transfer", "DataCloneError")
        const copy = structuredClone(message, { transfer: ports })
        if (copy.answer.ok) ports = copy.answer.transfer!
        held.resolve(() => super.postMessage(copy))
      }
    }
    const fs = filesystem(new Delayed(), () => io.asWorker())
    await fs.ready()
    const pending = rejection(fs.mounts.mount(diskMount("discard")))
    if (mode === "cancelled") {
      const deliver = await held.promise
      await fs.host.endParkedWaits()
      deliver()
    }
    expect(await pending).toMatchObject({
      errno: mode === "cancelled" ? Errno.ECANCELED : Errno.EIO,
    })
    await io.stopping.promise
    expect(ports).toHaveLength(2)
    for (const port of ports)
      expect(() => structuredClone(port, { transfer: [port] }).close()).toThrow(DOMException)
    expect(runtimeOpfsIoHost.reservedHandles).toBe(0)
  },
)

test("a throwing close and a failed termination keep the Web Lock until retry proves exit", async () => {
  const locks = setup(
    new FakeOpfsDirectory({
      close() {
        throw new Error("close")
      },
    }),
  )
  const first = Promise.withResolvers<void>()
  class RetryWorker extends TestOpfsWorker {
    attempts = 0
    override terminate(): void {
      if (++this.attempts === 1) {
        first.resolve()
        throw new Error("injected terminate failure")
      }
      super.terminate()
    }
  }
  const worker = new RetryWorker()
  worker.delayExit = true
  releases.push(() => worker.exit())
  const fs = filesystem(new Kernel(), () => worker.asWorker())
  await fs.ready()
  await fs.mounts.mount(diskMount("retry"))
  const disposal = rejection(fs.dispose())
  await first.promise
  await worker.stopping.promise
  expect(locks.held("waffle-diskfs-lock-retry")).toBe(true)
  expect(runtimeOpfsIoHost.reservedHandles).toBe(32)
  worker.exit()
  await disposal
  expect(worker.attempts).toBe(2)
  expect(locks.held("waffle-diskfs-lock-retry")).toBe(false)
  expect(runtimeOpfsIoHost.reservedHandles).toBe(0)
})

test("failed eligibility discards both the current offer and later staged ports", async () => {
  const host = new OpfsIoHost()
  const owner = host.owner({ opfsIo: testOpfsWorker })
  cleanup.push(() => owner.stop(false))
  const mounts = owner.prepare(
    ["/", "/next"].map((at) => ({ type: "diskfs", backend: "opfs", at, workspace: at })),
  )
  const rejected: number[] = []
  const kernel = new VfsKernelWorkerHost(
    (event) => {
      if (event.type === OpfsLeaseEvent.REJECT) rejected.push(event.leaseId)
    },
    {
      lockDisk: async () => {
        throw new Error("lock refused")
      },
    },
  )
  cleanup.push(() => kernel.dispose())
  const { response } = await kernel.handleRequest({
    id: 1,
    type: KernelRequestType.INIT,
    config: { mounts, ownerRuntimeId: owner.id },
  })
  expect(response).toMatchObject({ ok: false, message: "lock refused" })
  expect(rejected).toEqual(mounts.map((mount) => mount.opfs!.leaseId))
  for (const { opfs } of mounts) {
    for (const port of [opfs!.opfsPort, opfs!.opfsControl])
      expect(() => structuredClone(port, { transfer: [port] }).close()).toThrow(DOMException)
  }
})

test("a VFS error keeps its source across both directions of the lease handshake", async () => {
  setup()
  const fs = filesystem(new Kernel(), () => {
    throw new VfsError("STORAGE_UNAVAILABLE", "fixture", "factory refused")
  })
  await fs.ready()
  expect(await rejection(fs.mounts.mount(diskMount("source")))).toMatchObject({
    code: "STORAGE_UNAVAILABLE",
    vfs: "fixture",
    message: "factory refused",
  })
})
