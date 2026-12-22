import { bootEpochNs } from "../core/control/boot-clock.js"
import { TestOpfsWorker, testOpfsWorker } from "./fixtures/opfs-worker.js"
import { DEFAULT_HANDOFF_TIMEOUT_MS } from "../vfs/diskfs/opfs-messages.js"
import { fileURLToPath } from "node:url"
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { SharedFilesystem, type SharedFilesystemOptions } from "../browser/shared-fs.js"
import type { ContextLaneCharges } from "../browser/shared-fs-lanes.js"
import { connectRuntimeView, createRuntime, type RootedFilesystem, type Runtime } from "../index.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { SyncCaller } from "../vfs/engine-helpers.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { ENOENT as WASI_ENOENT } from "../core/control/errno.js"
import type { FsContextTable } from "../vfs/kernel/process-table.js"
import { DurableWriteError, isVfsIdentityRevoked } from "../vfs/runtime-bridge.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { DriverKind } from "../vfs/types.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import type { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js"
import { LaneState, WORD_OWNER_EPOCH, WORD_STATE } from "../vfs/transport/lane-layout.js"
import type { LaneSupervisor } from "../vfs/transport/supervisor.js"
import type { KernelWorkerInitConfig, KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { SocketScopeRegistry, unlinkSocketEntry } from "../vfs/worker/socket-scopes.js"
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js"
import type { OwnerControlMessage } from "../proc/owner/service.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js"
import { collectGarbage } from "./collect-garbage.ts"
import { InProcessOwnerWorker, pipeFreeOwnerHost } from "./owner-page-helpers.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"
import { FakeLocks, PAGE_CLIENT } from "../../../tools/waffle-sim/origin/locks.ts"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { memoryDisks } from "../testing/memory-disks.js"
import {
  hookKernelRequests,
  kernelWorkerClass,
  useKernelWorkerLocation,
  type KernelWorkerFake,
  type KernelWorkerFakeOptions,
} from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const encode = (text: string) => new TextEncoder().encode(text)
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed())
    await Promise.resolve()
      .then(stop)
      .catch(() => {})
})

// Settle through `.then`: Bun's `expect(promise).rejects` does not pump Worker replies.
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  )
}

function mountListOutcome(fs: SharedFilesystem): unknown {
  try {
    return fs.mounts.list()
  } catch (error) {
    return error
  }
}

function realWorker(options: SharedFilesystemOptions = {}): SharedFilesystem {
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
    ...options,
  })
  cleanup.push(() => fs.dispose())
  return fs
}

type FakeWorker = KernelWorkerFake & {
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(message: KernelWorkerRequest): void
  terminate(): void
}

/** The test played the owner of every lane it opened: it lets go of them, then disposes. */
function disposeAsOwner(fs: SharedFilesystem): Promise<void> {
  for (const laneId of Array.from(authorityLaneIds(fs))) fs.releaseSpawnLane(laneId)
  return fs.dispose()
}

const authorityLaneIds = (fs: SharedFilesystem) =>
  (Reflect.get(fs, "authorityLanes") as Map<number, unknown>).keys()

function inRealm(options: SharedFilesystemOptions = {}) {
  const Kernel = kernelWorkerClass()
  const fake = new Kernel() as FakeWorker
  const fs = new SharedFilesystem({
    storage: "memory",
    ...options,
    opfsIo: options.opfsIo ?? testOpfsWorker,
    worker: () => fake as unknown as Worker,
  })
  cleanup.push(() => disposeAsOwner(fs))
  return { fs, fake, engine: Reflect.get(fake.kernel, "engine") as VfsEngine }
}

function laneCount(fake: KernelWorkerFake): number {
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor
  return (Reflect.get(supervisor, "lanes") as ReadonlyMap<number, unknown>).size
}

const authorityLaneCount = (fs: SharedFilesystem) =>
  (Reflect.get(fs, "authorityLanes") as Map<number, unknown>).size

async function mountMemoryDisk(engine: VfsEngine, at: string) {
  const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
    formatIfEmpty: true,
    uid: 1000,
    gid: 1000,
  })
  return engine.mount({ at, driver, type: "diskfs", createMountPoint: true })
}

function runtimeWith(fake: KernelWorkerFake): Runtime {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: () => fake as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())
  return runtime
}

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>()
  return { promise, open: resolve }
}

test("a host write that runs out of space keeps the previous bytes", async () => {
  const fs = realWorker({ filesystemBudget: { tmpfsBytes: 256 * 1024 } })
  const previous = new Uint8Array(64 * 1024).fill(97)
  await fs.writeFile("/file", previous)
  const failed = await rejection(fs.writeFile("/file", new Uint8Array(300 * 1024).fill(98)))
  expect(failed).toBeInstanceOf(VfsErrnoError)
  expect(await fs.readFile("/file")).toEqual(previous)
  // The failed write left no private staging file behind.
  const leftovers = (await fs.listFiles("/")).filter((path) => !/^\/(dev|proc)\//u.test(path))
  expect(leftovers).toEqual(["/file"])
  expect(await fs.writeFile("/empty", new Uint8Array())).toBeUndefined()
  expect(await fs.readFile("/empty")).toEqual(new Uint8Array())
})

test("a replaced file keeps its mode", async () => {
  const { fs, fake } = inRealm()
  await fs.writeFile("/tool", "v1")
  await fake.request({ type: "writeFile", path: "/script", bytes: encode("a"), mode: 0o755 })
  await fs.writeFile("/script", "b")
  expect((await fs.stat("/script"))?.mode).toBe(0o755)
  expect((await fs.stat("/tool"))?.mode).toBe(0o644)
})

test("a host overwrite swaps contents in place and wakes watchers once", async () => {
  const fs = realWorker()
  await fs.writeFile("/doc", "v1")
  const before = await fs.lookup("/doc")
  const names: (string | null)[] = []
  let wake: (() => void) | undefined
  const watch = fs.watch("/", {
    recursive: true,
    onBatch: (batch) => {
      for (const event of batch.events) names.push(event.name)
      wake?.()
    },
  })
  cleanup.push(() => watch.close())
  // Each probe write is followed by its own event, so seeing it proves earlier events arrived.
  const settledThrough = async (probe: number) => {
    await fs.writeFile("/probe", new Uint8Array([probe]))
    while (!names.includes("probe")) {
      await new Promise<void>((resolve) => {
        wake = resolve
        setTimeout(resolve, 20)
      })
    }
  }
  await settledThrough(0)
  names.length = 0
  await fs.writeFile("/doc", "v2")
  await settledThrough(1)
  expect(names).toEqual(["doc", "probe"])
  expect((await fs.lookup("/doc"))?.ino).toBe(before?.ino)
  expect(await fs.readText("/doc")).toBe("v2")
})

test("a host write through a dangling symlink creates its referent", async () => {
  const fs = realWorker()
  await fs.mkdirp("/dir")
  await fs.host.symlink("target", "/dir/link")
  await fs.writeFile("/dir/link", "made")
  expect(await fs.readText("/dir/target")).toBe("made")
  expect(await fs.lookup("/dir/link")).toMatchObject({ kind: "symlink" })
  await fs.host.symlink("/missing/target", "/broken")
  expect(await rejection(fs.writeFile("/broken", "x"))).toMatchObject({ errno: Errno.ENOENT })
})

test("writeFileDurable resolves only for a durable commit receipt", async () => {
  const { fs, engine } = inRealm()
  await fs.ready()
  await mountMemoryDisk(engine, "/disk")
  expect(await fs.writeFileDurable("/disk/file", "kept")).toEqual({
    path: "/disk/file",
    durable: true,
  })
  expect(await fs.readText("/disk/file")).toBe("kept")
  const volatile = await rejection(fs.writeFileDurable("/tmp/file", "lost on reload"))
  expect(volatile).toBeInstanceOf(DurableWriteError)
  // tmpfs cannot earn a receipt, so the refusal comes before any visible write.
  expect(await fs.readFile("/tmp/file")).toBeUndefined()
})

test("conditional remove keeps a replacement made after it read the bytes", async () => {
  const { fs, fake, engine } = inRealm()
  const marker = encode("marker")
  const replacement = encode("replacement")
  await fs.writeFile("/file", marker)
  const open = engine.openParentRootForPath.bind(engine)
  let raced = false
  engine.openParentRootForPath = async (
    ...args: Parameters<VfsEngine["openParentRootForPath"]>
  ) => {
    const parent = await open(...args)
    if (raced) return parent
    raced = true
    const root = parent.parentRoot
    const readFile: typeof root.readFile = async (...readArgs) => {
      const read = await root.readFile(...readArgs)
      await fake.request({ type: "writeFile", path: "/file", bytes: replacement })
      return read
    }
    const parentRoot = new Proxy(root, {
      get: (target, key) => {
        if (key === "readFile") return readFile
        const value: unknown = Reflect.get(target, key)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
    return { ...parent, parentRoot }
  }
  expect(await fs.remove("/file", { ifContent: marker })).toBe(false)
  expect(await fs.readFile("/file")).toEqual(replacement)
})

test("dispose joins admitted host I/O before the kernel stops", async () => {
  const { fs, engine } = inRealm()
  await fs.writeFile("/slow", "data")
  const held = gate()
  const statPath = engine.statPath.bind(engine)
  engine.statPath = async (...args: Parameters<VfsEngine["statPath"]>) => {
    await held.promise
    return statPath(...args)
  }
  const order: string[] = []
  const pending = fs.stat("/slow").then((stat) => order.push(`stat:${stat?.kind}`))
  await Bun.sleep(10)
  const disposing = fs.dispose().then(() => order.push("disposed"))
  await Bun.sleep(20)
  expect(order).toEqual([])
  // Sealed admission: no new host work starts once disposal began.
  expect(await rejection(fs.readFile("/slow"))).toMatchObject({ errno: 11 })
  held.open()
  await Promise.all([pending, disposing])
  expect(order).toEqual(["stat:file", "disposed"])
})

test("Runtime.dispose surfaces a volume's failed close", async () => {
  const close = () => Promise.reject(new Error("close failed"))
  const openDisk = async () => ({ disk: new FaultingMemoryDisk(), close })
  const Kernel = kernelWorkerClass({ host: { ...memoryDisks(), openDisk } })
  const fake = new Kernel()
  const runtime = runtimeWith(fake)
  await runtime.filesystem.ready()
  await runtime.mounts.mount(diskMount("failing", "/mnt"))
  const failure = await rejection(runtime.dispose())
  expect(String(failure)).toContain("close failed")
  // The page guard is released: a new runtime can start.
  const next = runtimeWith(new Kernel())
  expect(next.disposed).toBe(false)
})

test("a kernel Worker crash fences every call, lane and watch", async () => {
  const { fs, fake, engine } = inRealm()
  await fs.ready()
  const identity = fs.createIdentity()
  const primary = fs.connect(identity)
  const thread = fs.connectSibling(identity)
  let lost = 0
  fs.onOwnershipLost = () => lost++
  const watch = fs.watch("/", {})
  engine.statPath = () => new Promise(() => {})
  const pending = rejection(fs.stat("/hang"))
  await Bun.sleep(10)
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent)
  expect(await pending).toBeInstanceOf(VfsOwnerLostError)
  expect(await rejection(fs.readFile("/later"))).toBeInstanceOf(VfsOwnerLostError)
  expect(fs.ownershipLost).toBe(true)
  expect(lost).toBe(1)
  expect(fs.state.status).toBe("failed")
  await watch.closed
  for (const lane of [primary, thread, fs.rootIdentity]) {
    expect(Atomics.load(new Int32Array(lane.sab, 0, 64), WORD_STATE)).toBe(LaneState.OWNER_LOST)
  }
  fake.onerror?.({ message: "again" } as ErrorEvent)
  expect(lost).toBe(1)
  await fs.dispose()
})

/** A filesystem whose kernel Worker records its stop in `events`, next to the test's own. */
function stopRecordingRealm(events: string[]) {
  const Kernel = kernelWorkerClass({ onStop: () => events.push("kernel stopped") })
  const fake = new Kernel() as FakeWorker
  const fs = new SharedFilesystem({ storage: "memory", worker: () => fake as unknown as Worker })
  cleanup.push(() => disposeAsOwner(fs))
  return { fs, fake }
}

function laneWords(lane: { readonly sab: SharedArrayBuffer }) {
  const ctrl = new Int32Array(lane.sab, 0, 64)
  return { epoch: Atomics.load(ctrl, WORD_OWNER_EPOCH), state: Atomics.load(ctrl, WORD_STATE) }
}

test("a kernel Worker crash wakes the owner's lane, then reports the stop once", async () => {
  const events: string[] = []
  const { fs, fake } = stopRecordingRealm(events)
  await fs.ready()
  const lane = fs.openSpawnLane(() => events.push("owner told"))
  await until(() => laneCount(fake) === 1, "the authority lane's admission")
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent)
  // The epoch latch is cleared and the lane woken; the stop proof follows the real stop.
  expect(laneWords(lane)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST })
  expect(events).toEqual(["kernel stopped", "owner told"])
  fake.onerror?.({ message: "again" } as ErrorEvent)
  expect(events).toEqual(["kernel stopped", "owner told"])
})

test("a lane opened after the kernel stopped is lost and told of the stop at once", async () => {
  const events: string[] = []
  const { fs, fake } = stopRecordingRealm(events)
  await fs.ready()
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent)
  const lane = fs.openSpawnLane(() => events.push("owner told"))
  expect(events).toEqual(["kernel stopped", "owner told"])
  expect(laneWords(lane)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST })
  // A stopped kernel holds nothing under the lane: the owner's release alone retires it.
  expect(await authorityLane(fs).admission).toBe("refused")
  fs.releaseSpawnLane(lane.laneId)
  expect(authorityLaneCount(fs)).toBe(0)
})

test("a kernel lost while it admits the owner's lane still wakes it and reports the stop", async () => {
  const events: string[] = []
  const { fs, fake } = stopRecordingRealm(events)
  await fs.ready()
  const lane = fs.openSpawnLane(() => events.push("owner told"))
  // The admission request is in flight; the loss lands before its reply.
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent)
  expect(laneWords(lane)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST })
  await fs.fenceSpawnLane(lane.laneId)
  expect(events).toEqual(["kernel stopped", "owner told"])
})

test("a refused lane admission wakes the lane as lost and reports the stop", async () => {
  const events: string[] = []
  const { fs, fake } = stopRecordingRealm(events)
  await fs.ready()
  const taken = fs.openSpawnLane(() => events.push("first told"))
  await until(() => laneCount(fake) === 1, "the first lane's admission")
  // A second admission of the same lane id is refused; nothing ran under it.
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor
  const next = new Int32Array(Reflect.get(fs, "allocator") as SharedArrayBuffer)
  Atomics.store(next, 0, taken.laneId)
  const refused = fs.openSpawnLane(() => events.push("second told"))
  await until(() => events.includes("second told"), "the refusal's stop report")
  expect(laneWords(refused)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST })
  expect(supervisor.hasLane(taken.laneId)).toBe(true)
  expect(events).toEqual(["second told"])
})

test("an ordinary guest lane attached after the owner's lane never takes its id", async () => {
  const { fs, fake } = inRealm()
  await fs.ready()
  const lane = fs.openSpawnLane(() => {})
  await until(() => laneCount(fake) === 1, "the authority lane's admission")
  const guest = fs.connect(fs.createIdentity())
  await until(() => laneCount(fake) === 2, "the guest lane's attach")
  expect(guest.laneId).not.toBe(lane.laneId)
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor
  expect(supervisor.hasLane(lane.laneId)).toBe(true)
  expect(laneWords(lane).state).toBe(LaneState.IDLE)
})

test("the fence returns the owner's lane: the kernel forgets it and a late request goes unserved", async () => {
  const { fs, fake } = inRealm()
  await fs.ready()
  const lane = fs.openSpawnLane(() => {})
  await until(() => laneCount(fake) === 1, "the authority lane's admission")
  await fs.fenceSpawnLane(lane.laneId)
  expect(laneCount(fake)).toBe(0)
  expect(laneWords(lane).state).toBe(LaneState.OWNER_LOST)
  // The kernel let go; the lane retires once the owner is proven to have let go too.
  expect(authorityLaneCount(fs)).toBe(1)
  fs.releaseSpawnLane(lane.laneId)
  expect(authorityLaneCount(fs)).toBe(0)
})

/** A kernel Worker that answers only `init`, refusing it when the test says so. */
function refusingKernel() {
  const posted: KernelWorkerRequest[] = []
  let terminated = false
  const worker = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null,
    addEventListener() {},
    terminate() {
      terminated = true
    },
    postMessage(message: KernelWorkerRequest) {
      posted.push(message)
    },
  }
  const refuseInit = () => {
    const init = posted.find((message) => message.type === "init")!
    worker.onmessage?.(
      new MessageEvent("message", { data: { id: init.id, ok: false, message: "refused" } }),
    )
  }
  return { worker, posted, refuseInit, terminated: () => terminated }
}

for (const when of ["outstanding", "after"] as const)
  test(`an owner lane admission sent ${when === "outstanding" ? "before" : "after"} a refused filesystem startup settles`, async () => {
    const kernel = refusingKernel()
    const fs = new SharedFilesystem({
      storage: "memory",
      worker: () => kernel.worker as unknown as Worker,
    })
    let told = 0
    const open = () => fs.openSpawnLane(() => told++)
    const early = when === "outstanding" ? open() : undefined
    kernel.refuseInit()
    await rejection(fs.ready())
    expect(kernel.terminated()).toBe(true)
    const lane = early ?? open()
    expect(told).toBe(1)
    // The admission settles as refused: the lane reads lost, and the fence and disposal finish.
    expect(await settlesWithin(fs.fenceSpawnLane(lane.laneId))).toBe(true)
    expect(laneWords(lane)).toEqual({ epoch: 0, state: LaneState.OWNER_LOST })
    fs.releaseSpawnLane(lane.laneId)
    expect(authorityLaneCount(fs)).toBe(0)
    expect(await settlesWithin(fs.dispose())).toBe(true)
    expect(told).toBe(1)
  })

/**
 * A ready filesystem charging its lanes to its own ledger; `charges` counts the lanes held, guest
 * lanes and the owner's authority lane (owner control memory) alike.
 */
async function ledgerRealm(embedderKernel = false) {
  const reservations = testReservations()
  const Kernel = kernelWorkerClass()
  const fake = new Kernel() as FakeWorker
  const fs = new SharedFilesystem(
    { storage: "memory", worker: () => fake as unknown as Worker },
    undefined,
    reservations,
    embedderKernel,
  )
  cleanup.push(() => disposeAsOwner(fs))
  await fs.ready()
  const charges = () =>
    reservations
      .snapshot()
      .holders.filter((holder) => holder.label === "filesystem-root" || holder.label === "control")
      .length
  return { fs, fake, charges }
}

/** The owner host's kernel hooks on `fs`, with native, uncharged owner buffers. */
function ledgerKernelHost(fs: Awaited<ReturnType<typeof ledgerRealm>>["fs"]) {
  return {
    kernel: {
      open: (stopped: () => void) => fs.openSpawnLane(stopped),
      fence: (laneId: number) => fs.fenceSpawnLane(laneId),
      release: (laneId: number) => fs.releaseSpawnLane(laneId),
    },
    allocate: (length: number) => new SharedArrayBuffer(length),
    allocateGrowable: (initial: number, maximum: number) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
  }
}

/** A process-owner Worker that keeps nothing it is sent, so a fenced lane can be collected. */
function forgetfulOwnerWorker() {
  let onclose: ((event: Pick<Event, "isTrusted">) => void) | undefined
  const worker = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: ErrorEvent) => void) | null,
    postMessage() {},
    // Bun proves a Worker's exit by its trusted close event.
    addEventListener(type: string, listener: (event: Pick<Event, "isTrusted">) => void) {
      if (type === "close") onclose = listener
    },
    terminate() {
      onclose?.({ isTrusted: true })
    },
  }
  return worker
}

for (const stop of ["dispose", "fault"] as const) {
  test(`an owner ${stop} returns its authority lane and charge, and the embedder keeps its filesystem`, async () => {
    const { fs, fake, charges } = await ledgerRealm()
    const worker = forgetfulOwnerWorker()
    let fenced: Promise<boolean> | undefined
    const host = new ProcessOwnerHost({
      bootEpochNs: bootEpochNs(),
      ...pipeFreeOwnerHost,
      worker: () => worker as unknown as Worker,
      ...ledgerKernelHost(fs),
      launch() {},
      fault: (_error, fence) => {
        fenced = fence
      },
    })
    cleanup.push(() => host.dispose())
    const root = createWorkerProcessTransport({ capacity: 4 })
    root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
    const identity = fs.createIdentity()
    const before = charges()
    // The first image starts the owner, which opens its authority lane.
    host.registerImage(host.registerRoot(root, identity), root, identity)
    expect(charges()).toBe(before + 1)
    await until(() => laneCount(fake) === 1, "the authority lane's admission")
    if (stop === "dispose") host.dispose()
    else worker.onerror?.({ message: "owner crashed" } as ErrorEvent)
    if (stop === "fault") await fenced
    await until(() => laneCount(fake) === 0, "the kernel's release of the lane")
    expect((Reflect.get(fs, "authorityLanes") as Map<number, unknown>).size).toBe(0)
    for (let round = 0; round < 500 && charges() > before; round++) {
      Bun.gc(true)
      await Bun.sleep(5)
    }
    expect(charges()).toBe(before)
    // The root's identity stays charged; using it here keeps it reachable through the collection.
    expect(identity.laneId).toBeGreaterThan(0)
    // The owner's stop is not the filesystem's: the embedder still reads and writes.
    expect(fs.ownershipLost).toBe(false)
    await fs.writeFile("/after-owner", "kept")
    expect(await fs.readText("/after-owner")).toBe("kept")
  })
}

test("a refused owner lane admission keeps its charge until the owner drops its own view", async () => {
  const { fs, fake, charges } = await ledgerRealm()
  // An admitted lane's id is handed out again below, so the owner's admission is refused.
  const taken = fs.openSpawnLane(() => {})
  await until(() => laneCount(fake) === 1, "the first lane's admission")
  // A real owner service in this realm. Like a Worker, it gets its own wrapper of the lane, which
  // the ledger never sees, and the stop proof waits until the test delivers it.
  const worker = new InProcessOwnerWorker()
  const post = worker.postMessage.bind(worker)
  const stops: OwnerControlMessage[] = []
  worker.postMessage = (message: OwnerControlMessage) => {
    if (message.type === "kernel-stopped") stops.push(message)
    else if (message.type === "kernel") post({ ...message, lane: structuredClone(message.lane) })
    else post(message)
  }
  const host = new ProcessOwnerHost({
    bootEpochNs: bootEpochNs(),
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    ...ledgerKernelHost(fs),
    launch() {},
    fault() {},
  })
  cleanup.push(() => host.dispose())
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const identity = fs.createIdentity()
  Atomics.store(new Int32Array(Reflect.get(fs, "allocator") as SharedArrayBuffer), 0, taken.laneId)
  const before = charges()
  host.registerImage(host.registerRoot(root, identity), root, identity)
  expect(charges()).toBe(before + 1)
  await until(() => stops.length === 1, "the refusal's stop proof")
  await until(() => Reflect.get(worker.service, "kernel") !== undefined, "the owner's lane")
  // The owner still holds the lane: the page keeps it, and its charge, through every collection.
  for (let round = 0; round < 50; round++) {
    Bun.gc(true)
    await Bun.sleep(5)
  }
  expect(charges()).toBe(before + 1)
  post(stops[0]!)
  await until(() => Reflect.get(worker.service, "kernelStopped") === true, "the stop proof")
  for (let round = 0; round < 500 && charges() > before; round++) {
    Bun.gc(true)
    await Bun.sleep(5)
  }
  expect(charges()).toBe(before)
  // The owner's lane reused the first lane's id, so the page tracked only the owner's: now none.
  expect((Reflect.get(fs, "authorityLanes") as Map<number, unknown>).size).toBe(0)
  // Still running: the refusal is not an owner fault.
  expect(host.failed).toBeUndefined()
  // Both stay reachable through the collection: the admitted lane and the root's identity.
  expect(taken.laneId).toBeGreaterThan(0)
  expect(identity.laneId).toBeGreaterThan(0)
})

/** A real owner service behind a recording page port; `sent` lists what the page posted it. */
function recordedOwner(host: ConstructorParameters<typeof ProcessOwnerHost>[0]["kernel"]) {
  const worker = new InProcessOwnerWorker()
  const post = worker.postMessage.bind(worker)
  const sent: string[] = []
  worker.postMessage = (message: OwnerControlMessage) => {
    sent.push(message.type)
    // A Worker gets its own wrapper of the lane, which the page's ledger never sees.
    if (message.type === "kernel") post({ ...message, lane: structuredClone(message.lane) })
    else post(message)
  }
  const owner = new ProcessOwnerHost({
    bootEpochNs: bootEpochNs(),
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    kernel: host,
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {},
  })
  return { worker, owner, sent }
}

function startOwner(fs: SharedFilesystem, owner: ProcessOwnerHost) {
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const identity = fs.createIdentity()
  owner.registerImage(owner.registerRoot(root, identity), root, identity)
  return identity
}

/** The one authority lane `fs` tracks. */
function authorityLane(fs: SharedFilesystem) {
  const lanes = Reflect.get(fs, "authorityLanes") as Map<number, { admission: Promise<string> }>
  expect(lanes.size).toBe(1)
  return Array.from(lanes.values())[0]!
}

/** The kernel fails its first `terminate`: it, and every record it holds, lives on. */
function kernelStopFailsOnce(fake: FakeWorker) {
  const terminate = fake.terminate.bind(fake)
  let failures = 1
  fake.terminate = () => {
    if (failures-- > 0) throw new Error("terminate failed")
    terminate()
  }
}

/** The kernel serves `type` but its reply never reaches the page. */
function dropReplies(fake: FakeWorker, type: KernelWorkerRequest["type"]) {
  const deliver = fake.deliver.bind(fake)
  const dropped = new Set<number>()
  const post = fake.postMessage.bind(fake)
  fake.postMessage = (message: KernelWorkerRequest) => {
    if (message.type === type) dropped.add(message.id)
    post(message)
  }
  fake.deliver = (data) => {
    const id = (data as { id?: number }).id ?? 0
    if (!dropped.has(id)) deliver(data)
  }
  return dropped
}

/** The kernel never receives `type`: the request is held for good. */
function holdRequests(fake: FakeWorker, type: KernelWorkerRequest["type"]) {
  const held: KernelWorkerRequest[] = []
  const post = fake.postMessage.bind(fake)
  fake.postMessage = (message: KernelWorkerRequest) => {
    if (message.type === type) held.push(message)
    else post(message)
  }
  return held
}

test("an admission reply lost before the owner stops retires the lane once the kernel stops", async () => {
  const { fs, fake, charges } = await ledgerRealm()
  dropReplies(fake, "attachAuthorityLane")
  kernelStopFailsOnce(fake)
  const { owner, sent } = recordedOwner({
    open: (stopped) => fs.openSpawnLane(stopped),
    fence: (laneId) => fs.fenceSpawnLane(laneId),
    release: (laneId) => fs.releaseSpawnLane(laneId),
  })
  cleanup.push(() => owner.dispose())
  const identity = startOwner(fs, owner)
  // The root identity's lane stays charged; only the authority lane comes and goes.
  const before = charges() - 1
  await until(() => laneCount(fake) === 1, "the kernel's admission of the owner's lane")
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent)
  const admission = await authorityLane(fs).admission
  // No stop proof: the owner's held exits and rollbacks keep waiting for a real stop.
  expect(sent).not.toContain("kernel-stopped")
  expect(admission).toBe("lost")
  // The owner let go first; nothing proves the kernel did: the lane and its charge stay.
  owner.dispose()
  await Promise.resolve()
  authorityLane(fs)
  expect(charges()).toBe(before + 1)
  // The kernel's stop is the other half: the lane retires and its charge returns.
  await fs.dispose().catch(() => {})
  expect(authorityLaneCount(fs)).toBe(0)
  expect(charges()).toBe(before)
  expect(fs.stopped).toBe(true)
  expect(identity.laneId).toBeGreaterThan(0)
})

test("a fence reply lost after admission keeps the lane until the kernel Worker stops", async () => {
  const { fs, fake, charges } = await ledgerRealm()
  const fences = holdRequests(fake, "fenceSpawnLane")
  kernelStopFailsOnce(fake)
  const { owner } = recordedOwner({
    open: (stopped) => fs.openSpawnLane(stopped),
    fence: (laneId) => fs.fenceSpawnLane(laneId),
    release: (laneId) => fs.releaseSpawnLane(laneId),
  })
  cleanup.push(() => owner.dispose())
  const identity = startOwner(fs, owner)
  const before = charges() - 1
  expect(await authorityLane(fs).admission).toBe("admitted")
  // The owner stopped and the fence went out, but its acknowledgement never comes back.
  owner.dispose()
  await until(() => fences.length === 1, "the fence request")
  // The kernel is lost to the page, but its stop fails: it still holds the lane.
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent)
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  expect(laneCount(fake)).toBe(1)
  authorityLane(fs)
  expect(charges()).toBe(before + 1)
  expect(fs.stopped).toBe(false)
  await fs.dispose().catch(() => {})
  expect(authorityLaneCount(fs)).toBe(0)
  expect(charges()).toBe(before)
  expect(fs.stopped).toBe(true)
  expect(identity.laneId).toBeGreaterThan(0)
})

test("a refusal that arrives before the host is lost still reads as refused", async () => {
  const { fs, fake } = await ledgerRealm()
  kernelStopFailsOnce(fake)
  const taken = fs.openSpawnLane(() => {})
  await until(() => laneCount(fake) === 1, "the first lane's admission")
  Atomics.store(new Int32Array(Reflect.get(fs, "allocator") as SharedArrayBuffer), 0, taken.laneId)
  // The host is lost right after the refusal arrives, before its continuation runs.
  const deliver = fake.deliver.bind(fake)
  fake.deliver = (data) => {
    deliver(data)
    if ((data as { ok?: boolean }).ok === false)
      queueMicrotask(() => fake.onerror?.({ message: "kernel crashed" } as ErrorEvent))
  }
  let told = 0
  fs.openSpawnLane(() => told++)
  const lanes = Reflect.get(fs, "authorityLanes") as Map<number, { admission: Promise<string> }>
  const refused = lanes.get(taken.laneId)!
  expect(await refused.admission).toBe("refused")
  // The kernel did not stop, but its refusal proves it holds nothing under the lane.
  expect(told).toBe(1)
})

for (const first of ["dispose", "fault"] as const)
  test(`an owner terminate that throws in ${first} is retried, and the stop then retires its lane`, async () => {
    const { fs, fake, charges } = await ledgerRealm()
    const { worker, owner } = recordedOwner({
      open: (stopped) => fs.openSpawnLane(stopped),
      fence: (laneId) => fs.fenceSpawnLane(laneId),
      release: (laneId) => fs.releaseSpawnLane(laneId),
    })
    const identity = startOwner(fs, owner)
    const before = charges() - 1
    expect(await authorityLane(fs).admission).toBe("admitted")
    const terminate = worker.terminate.bind(worker)
    let attempts = 0
    worker.terminate = () => {
      if (attempts++ === 0) throw new Error("terminate failed")
      terminate()
    }
    if (first === "dispose") owner.dispose()
    else owner.terminate()
    // The kernel sealed the lane, but the owner may still map it: it stays, with its charge.
    await until(() => laneCount(fake) === 0, "the kernel's fence")
    await authorityLane(fs).admission
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    authorityLane(fs)
    expect(charges()).toBe(before + 1)
    expect(owner.stopFailure).toMatchObject({ error: { message: "terminate failed" } })
    owner.retryStop()
    expect(attempts).toBe(2)
    expect(owner.stopFailure).toBeUndefined()
    await until(() => authorityLaneCount(fs) === 0, "the lane's retirement")
    expect(charges()).toBe(before)
    await fs.dispose()
    expect(fs.stopped).toBe(true)
    expect(identity.laneId).toBeGreaterThan(0)
  })

test("a process owner whose stop throws keeps its lane charged past disposal until its exit is proven", async () => {
  const { fs, charges } = await ledgerRealm()
  const { worker, owner } = recordedOwner({
    open: (stopped) => fs.openSpawnLane(stopped),
    fence: (laneId) => fs.fenceSpawnLane(laneId),
    release: (laneId) => fs.releaseSpawnLane(laneId),
  })
  cleanup.push(() => owner.dispose())
  const identity = startOwner(fs, owner)
  const before = charges() - 1
  expect(await authorityLane(fs).admission).toBe("admitted")
  const terminate = worker.terminate.bind(worker)
  worker.terminate = () => {
    throw new Error("terminate failed")
  }
  // The failure is kept for the broker's retry, and the stop stays unproven meanwhile.
  owner.dispose()
  await fs.dispose()
  // The kernel's exit is proven, but the owner may still map its lane: it stays, with its charge.
  expect(fs.stopped).toBe(true)
  authorityLane(fs)
  expect(charges()).toBe(before + 1)
  // A retried stop whose exit is proven ends the owner's half, after the filesystem's disposal.
  worker.terminate = terminate
  owner.retryStop()
  await until(() => authorityLaneCount(fs) === 0, "the lane's retirement")
  expect(charges()).toBe(before)
  expect(identity.laneId).toBeGreaterThan(0)
})

const OPFS_LOST_PROBE = `
const { OpfsExtentDisk } = await import(process.argv[1]);
const settle = (promise) => promise.then(() => "resolved", (error) => error.errno);
const { port1, port2 } = new MessageChannel();
port2.onmessage = (event) => {
  if (event.data.kind === "open") port2.postMessage({ id: event.data.id, ok: true });
};
const disk = await OpfsExtentDisk.open({ port: port1, dirName: "lost", incarnation: 1, maxHandles: 2, handoffMs: 0 });
const pending = settle(disk.read({ extent: 0, block: 0 }, new Uint8Array(4096)));
port1.dispatchEvent(new MessageEvent("messageerror"));
const results = [await pending];
results.push(await settle(disk.read({ extent: 0, block: 0 }, new Uint8Array(4096))));
results.push(await settle(disk.close()));
port2.close();
console.log(JSON.stringify(results));
`

test("a lost OPFS I/O worker rejects pending and later disk requests", async () => {
  const module = fileURLToPath(new URL("../vfs/diskfs/opfs-disk.ts", import.meta.url))
  const probe = Bun.spawn([process.execPath, "-e", OPFS_LOST_PROBE, module], {
    stdout: "pipe",
    stderr: "inherit",
  })
  const output = await new Response(probe.stdout).text()
  expect(await probe.exited).toBe(0)
  expect(JSON.parse(output)).toEqual([Errno.EIO, Errno.EIO, Errno.EIO])
})

test("the kernel init message carries no dead machineId", async () => {
  let config: KernelWorkerInitConfig | undefined
  const recorder = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null,
    addEventListener() {},
    terminate() {},
    postMessage(message: KernelWorkerRequest) {
      if (message.type === "init") config = message.config
      queueMicrotask(() =>
        recorder.onmessage?.(
          new MessageEvent("message", { data: { id: message.id, ok: false, message: "recorded" } }),
        ),
      )
    },
  }
  const fs = new SharedFilesystem({
    storage: "opfs",
    opfsIo: testOpfsWorker,
    worker: () => recorder as unknown as Worker,
  })
  await rejection(fs.ready())
  await fs.dispose()
  expect(config).toBeDefined()
  expect("machineId" in config!).toBe(false)
  // A persistent root still gets a volatile, sticky /tmp.
  expect(config!.mounts[0]).toMatchObject({ at: "/", type: "diskfs", backend: "opfs" })
  expect(config!.mounts.find((mount) => mount.at === "/tmp")).toEqual({
    at: "/tmp",
    type: "tmpfs",
    rootMode: 0o1777,
    createMountPoint: true,
  })
})

test("lane buffers are reserved in the runtime's shared-memory ledger", async () => {
  const Kernel = kernelWorkerClass()
  const runtime = runtimeWith(new Kernel())
  const lanes = () =>
    runtime.sharedMemory.snapshot().holders.filter((holder) => holder.label === "filesystem-root")
      .length
  const before = lanes()
  expect(before).toBeGreaterThanOrEqual(1)
  runtime.filesystem.createIdentity()
  expect(lanes()).toBe(before + 1)
  expect(
    runtime.sharedMemory.snapshot().holders.find((holder) => holder.label === "filesystem-root"),
  ).toMatchObject({ declaredBytes: 68 * 1024 })
})

test("thread churn retains no sibling lanes or kernel lane registrations", async () => {
  const { fs, fake } = inRealm()
  await fs.ready()
  const identity = fs.createIdentity()
  fs.connect(identity)
  for (let i = 0; i < 24; i++) {
    const thread = fs.connectSibling(identity)
    await fs.drain()
    void fs.detachLane({ ...thread })
  }
  await fs.drain()
  expect((Reflect.get(fs, "siblingLanes") as Map<number, unknown>).size).toBe(0)
  expect(laneCount(fake)).toBe(1)
  // A process exit alone (no explicit detach) releases its lane registration.
  const other = fs.createIdentity()
  fs.connect(other)
  fs.connectSibling(other)
  await fs.drain()
  expect(laneCount(fake)).toBe(3)
  fs.reap(other)
  await fs.drain()
  expect(laneCount(fake)).toBe(1)
  await fs.quiesce(identity)
  expect(laneCount(fake)).toBe(0)
})

async function boundedFilesystemFixture() {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(64 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const ledger = new SharedMemoryLedger(platform)
  const reservations = ledger.openRuntime(platform)
  const Kernel = kernelWorkerClass()
  const fake = new Kernel() as FakeWorker
  const fs = new SharedFilesystem(
    { storage: "memory", worker: () => fake as unknown as Worker },
    undefined,
    reservations,
  )
  cleanup.push(async () => {
    await fs.dispose()
    reservations.dispose()
  })
  await fs.ready()
  const rootLanes = (liveOnly = false) =>
    reservations
      .snapshot()
      .holders.filter(
        (holder) => holder.label === "filesystem-root" && (!liveOnly || holder.state !== "idle"),
      ).length
  return { platform, reservations, Kernel, fake, fs, rootLanes }
}

test("detached sibling lanes unpin after kernel detach so thread churn returns receipts while the pid lives", async () => {
  const { platform, Kernel, fs, rootLanes } = await boundedFilesystemFixture()
  const chargedLanes = Reflect.get(fs, "charges") as ContextLaneCharges

  const churnOnce = (identity: ReturnType<SharedFilesystem["createPrivateIdentity"]>) => {
    const thread = fs.connectSibling(identity)
    const ref = new WeakRef(thread.sab)
    thread.port.close()
    void fs.detachLane({ ...thread })
    return ref
  }

  // Private PID: detached siblings unpin once kernel detach settles and recycle into the bounded
  // idle spare pool (no per-PID lane-map growth; zero live sibling lanes kept after drain).
  const privateId = fs.createPrivateIdentity()
  const privatePrimary = fs.connect(privateId)
  cleanup.push(() => privatePrimary.port.close())
  const privateBaseline = rootLanes(true)
  for (let i = 0; i < 16; i++) churnOnce(privateId)
  await fs.drain()
  expect(rootLanes(true)).toBe(privateBaseline)
  expect(rootLanes()).toBeLessThanOrEqual(privateBaseline + 8)
  expect(chargedLanes.get(privateId.contextKey)?.lanes.size).toBe(1)
  // A subsequent thread reuses a pooled spare and drops from the live PID's map on detach.
  churnOnce(privateId)
  await fs.drain()
  expect(rootLanes(true)).toBe(privateBaseline)
  expect(chargedLanes.get(privateId.contextKey)?.lanes.size).toBe(1)
  churnOnce(privateId)
  expect(chargedLanes.get(privateId.contextKey)?.lanes.size).toBe(2)
  await fs.drain()
  expect(rootLanes(true)).toBe(privateBaseline)
  expect(chargedLanes.get(privateId.contextKey)?.lanes.size).toBe(1)

  // Exposed PID: detached siblings drop from the lane charges immediately on detach and collect while PID lives.
  const exposedId = fs.createPrivateIdentity()
  const exposedPrimary = fs.connect(exposedId)
  cleanup.push(() => exposedPrimary.port.close())
  fs.exposeProcess(exposedId.contextKey)
  const exposedBaseline = rootLanes(true)
  const exposedRefs: WeakRef<SharedArrayBuffer>[] = []
  for (let i = 0; i < 16; i++) exposedRefs.push(churnOnce(exposedId))
  await fs.drain()
  expect(chargedLanes.get(exposedId.contextKey)?.lanes.size).toBe(1)
  expect(
    await collectGarbage(
      () =>
        exposedRefs.every((ref) => ref.deref() === undefined) &&
        rootLanes(true) === exposedBaseline,
    ),
  ).toBe(true)

  // Detach in flight: a sibling stays pinned until the kernel confirms detach, then collects (exposed)
  // or recycles into the idle spare pool (private).
  const detachGate = Promise.withResolvers<void>()
  const detachGuestLane = fs.host.detachGuestLane.bind(fs.host)
  let gatedLaneId: number | undefined
  fs.host.detachGuestLane = (laneId) => {
    const pending = detachGuestLane(laneId)
    if (gatedLaneId === undefined) {
      gatedLaneId = laneId
      return detachGate.promise.then(() => pending)
    }
    return pending
  }
  const pendingRef = churnOnce(exposedId)
  await collectGarbage()
  expect(pendingRef.deref()).toBeDefined()
  expect(rootLanes(true)).toBe(exposedBaseline + 1)
  detachGate.resolve()
  await fs.drain()
  expect(
    await collectGarbage(
      () => pendingRef.deref() === undefined && rootLanes(true) === exposedBaseline,
    ),
  ).toBe(true)

  // Without any finalization, a private sibling returns its bytes to the idle pool once its Worker is gone.
  const withheldLedger = new SharedMemoryLedger(platform, undefined, () => ({ register() {} }))
  const withheldReservations = withheldLedger.openRuntime(platform)
  const withheldFake = new Kernel() as FakeWorker
  const withheldFs = new SharedFilesystem(
    { storage: "memory", worker: () => withheldFake as unknown as Worker },
    undefined,
    withheldReservations,
  )
  cleanup.push(async () => {
    await withheldFs.dispose()
    withheldReservations.dispose()
  })
  await withheldFs.ready()
  const withheldLanes = (liveOnly = false) =>
    withheldReservations
      .snapshot()
      .holders.filter(
        (holder) => holder.label === "filesystem-root" && (!liveOnly || holder.state !== "idle"),
      ).length
  const withheldBase = withheldLanes(true)
  const withheldId = withheldFs.createPrivateIdentity()
  const withheldPrimary = withheldFs.connect(withheldId)
  const endSibling = () => {
    const sibling = withheldFs.connectSibling(withheldId)
    sibling.port.close()
    return withheldFs.endLane({ ...sibling })
  }
  const workerGone = await endSibling()
  expect(withheldLanes(true)).toBe(withheldBase + 2)
  workerGone()
  expect(withheldLanes(true)).toBe(withheldBase + 1)
  // One whose Worker is not known to be gone stays charged live until the PID is released.
  await endSibling()
  expect(withheldLanes(true)).toBe(withheldBase + 2)
  withheldPrimary.port.close()
  await withheldFs.reapProcess(withheldId)
  withheldFs.releaseLanes(withheldId, true)
  expect(withheldLanes(true)).toBe(withheldBase)
})

test("a refused ordinary or sibling lane attach rolls back kernel registration before unpinning", async () => {
  const { fake, fs, rootLanes } = await boundedFilesystemFixture()
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor
  const chargedLanes = Reflect.get(fs, "charges") as ContextLaneCharges
  const lanesMap = Reflect.get(fs, "lanes") as Map<number, unknown>

  // Intercept attachGuestLane so we can gate kernel execution and observe reply delivery before page catch.
  const hooks = hookKernelRequests(fake.kernel)
  let gate: PromiseWithResolvers<void> | undefined
  hooks.onRequest = (req) => {
    if (req.type !== "attachLane" || !gate) return
    const held = gate.promise
    gate = undefined
    return held
  }
  let onReplyRejection: ((error: unknown) => void) | undefined
  let lastAttach: Promise<void> | undefined
  const attachGuestLane = fs.host.attachGuestLane.bind(fs.host)
  fs.host.attachGuestLane = (...args) => {
    const pending = attachGuestLane(...args).then(
      () => {},
      (error: unknown) => {
        const inspect = onReplyRejection
        onReplyRejection = undefined
        inspect?.(error)
        throw error
      },
    )
    lastAttach = pending
    return pending
  }

  // Case 1: connectSibling() races with kernel exitProcess (processTable.ensureProcess throws EBADF after registerExternalLane).
  // Scoped so `retiredParent` releases its SAB reference before Case 2 reuses the pooled spare.
  await (async () => {
    const retiredParent = fs.createPrivateIdentity()
    const retiredPort = fs.connect(retiredParent).port
    await lastAttach
    const baseline = rootLanes()

    const siblingGate = Promise.withResolvers<void>()
    gate = siblingGate
    let siblingLaneId = -1
    const siblingRef = (() => {
      const conn = fs.connectSibling(retiredParent)
      siblingLaneId = conn.laneId
      conn.port.close()
      return new WeakRef(conn.sab)
    })()
    // Process exits in the kernel while the sibling attachLane request is still in flight.
    await fake.request({ type: "exitProcess", contextKey: retiredParent.contextKey })
    // Real accounting pin holds the sibling lane before the refusal arrives.
    expect(chargedLanes.get(retiredParent.contextKey)?.lanes.get(siblingLaneId)?.pinned).toBe(
      siblingRef.deref(),
    )
    expect(siblingRef.deref()).toBeDefined()

    let siblingReplyObserved = false
    let siblingMappedAtReply: boolean | undefined
    let siblingPinnedAtReply = false
    let siblingErr: unknown
    onReplyRejection = (err) => {
      siblingReplyObserved = true
      siblingErr = err
      // At reply delivery, the kernel has already rolled back supervisor registration while the page still holds its pin.
      siblingMappedAtReply = supervisor.hasLane(siblingLaneId)
      siblingPinnedAtReply =
        chargedLanes.get(retiredParent.contextKey)?.lanes.get(siblingLaneId)?.pinned ===
        siblingRef.deref()
    }
    siblingGate.resolve()
    await lastAttach?.catch(() => {})
    expect(siblingReplyObserved).toBe(true)
    expect(siblingErr).toBeInstanceOf(VfsErrnoError)
    expect((siblingErr as VfsErrnoError).errno).toBe(Errno.EBADF)
    expect(siblingMappedAtReply).toBe(false)
    expect(siblingPinnedAtReply).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(
      chargedLanes.get(retiredParent.contextKey)?.lanes.get(siblingLaneId)?.pinned,
    ).toBeUndefined()
    // Kernel refusal drops the page pin so the wrapper collects, while keeping the guest hold
    // until the sibling or process proves exit.
    expect(await collectGarbage(() => siblingRef.deref() === undefined)).toBe(true)
    expect(rootLanes()).toBe(baseline + 1)
    retiredPort.close()
    await fs.reapProcess(retiredParent)
    fs.releaseLanes(retiredParent, true)
    await Promise.resolve()
    expect(rootLanes(true)).toBe(baseline - 1)
  })()

  // Case 2: connect() whose attachLane fails in dispatcher.attachLane also rolls back supervisor registration and unpins.
  const directBaseline = rootLanes(true)
  const directGate = Promise.withResolvers<void>()
  gate = directGate
  let directLaneId = -1
  let directContext = -1
  const directRef = (() => {
    const identity = fs.createPrivateIdentity()
    directLaneId = identity.laneId
    directContext = identity.contextKey
    const conn = fs.connect(identity)
    conn.port.close()
    return new WeakRef(identity.sab)
  })()
  // Force dispatcher.attachLaneSettled to throw ESRCH after registerExternalLane has registered directLaneId.
  const dispatcher = Reflect.get(fake.kernel, "dispatcher") as VfsKernelDispatcher
  const origAttach = dispatcher.attachLaneSettled.bind(dispatcher)
  dispatcher.attachLaneSettled = (...args) => {
    dispatcher.attachLaneSettled = origAttach
    if (args[0].laneId === directLaneId) throw new VfsErrnoError(Errno.ESRCH, "retired process")
    return origAttach(...args)
  }
  expect(chargedLanes.get(directContext)?.lanes.get(directLaneId)?.pinned).toBe(directRef.deref())
  expect(directRef.deref()).toBeDefined()

  let directReplyObserved = false
  let directMappedAtReply: boolean | undefined
  let directPinnedAtReply = false
  let directErr: unknown
  onReplyRejection = (err) => {
    directReplyObserved = true
    directErr = err
    directMappedAtReply = supervisor.hasLane(directLaneId)
    directPinnedAtReply =
      chargedLanes.get(directContext)?.lanes.get(directLaneId)?.pinned === directRef.deref()
  }
  directGate.resolve()
  await lastAttach?.catch(() => {})
  expect(directReplyObserved).toBe(true)
  expect(directErr).toBeInstanceOf(VfsErrnoError)
  expect((directErr as VfsErrnoError).errno).toBe(Errno.ESRCH)
  expect(directMappedAtReply).toBe(false)
  expect(directPinnedAtReply).toBe(true)
  await Promise.resolve()
  await Promise.resolve()
  expect(lanesMap.has(directLaneId)).toBe(false)
  expect(chargedLanes.get(directContext)?.lanes.get(directLaneId)?.pinned).toBeUndefined()
  expect(await collectGarbage(() => directRef.deref() === undefined)).toBe(true)
  expect(rootLanes(true)).toBe(directBaseline + 1)
  // Guest exit proof then returns the refused attach's lane charge.
  await fs.reapProcess({
    contextKey: directContext,
    laneId: directLaneId,
    sab: new SharedArrayBuffer(fs.rootIdentity.sab.byteLength),
    sections: new SharedArrayBuffer(4),
    revocations: [],
  } as unknown as Parameters<SharedFilesystem["reapProcess"]>[0])
  fs.releaseLanes({ contextKey: directContext }, true)
  await Promise.resolve()
  expect(rootLanes(true)).toBe(directBaseline)
})

test("reconnecting a lane supersedes a failing earlier attach without revoking or unpinning", async () => {
  const { fake, fs } = await boundedFilesystemFixture()
  const supervisor = Reflect.get(fake.kernel, "supervisor") as LaneSupervisor
  const chargedLanes = Reflect.get(fs, "charges") as ContextLaneCharges
  const lanesMap = Reflect.get(fs, "lanes") as Map<number, unknown>

  const identity = fs.createPrivateIdentity()
  const firstReject = Promise.withResolvers<void>()
  const attachGuestLane = fs.host.attachGuestLane.bind(fs.host)
  let calls = 0
  let secondAttach: Promise<void> | undefined
  fs.host.attachGuestLane = (...args) => {
    calls++
    if (calls === 1) {
      args[3].close()
      return firstReject.promise
    }
    secondAttach = attachGuestLane(...args)
    return secondAttach
  }

  // First connect's attach RPC is still pending when a second connect replaces it.
  const first = fs.connect(identity)
  first.port.close()
  const replacement = fs.connect(identity)
  cleanup.push(() => replacement.port.close())
  await secondAttach

  // Now the superseded first attach fails: its catch must leave the newer attachment intact.
  firstReject.reject(new VfsErrnoError(Errno.EIO, "superseded attach"))
  await Promise.resolve()
  await Promise.resolve()
  await fs.drain()

  const ctrl = new Int32Array(identity.sab, 0, 64)
  expect(supervisor.hasLane(identity.laneId)).toBe(true)
  expect(lanesMap.get(identity.laneId)).toBe(identity)
  expect(chargedLanes.get(identity.contextKey)?.lanes.get(identity.laneId)?.pinned).toBe(
    identity.sab,
  )
  expect(isVfsIdentityRevoked(identity)).toBe(false)
  expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.IDLE)

  const guest = new VfsGuestClient({
    laneId: replacement.laneId,
    sab: replacement.sab,
    doorbellPort: replacement.port,
    ownerEpoch: replacement.ownerEpoch,
    caller: replacement.caller,
    attachGeneration: replacement.attachGeneration,
  })
  await guest.mkdir("/after-reconnect")
  expect(await fs.stat("/after-reconnect")).toMatchObject({ kind: "dir" })
})

async function socketFixture() {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) })
  const root = await engine.openRoot("/")
  await root.mkdir("scope")
  const scope = await root.stat("scope")
  const mountId = engine.listMounts()[0]!.id
  const directory = { kind: "vfs", file: { mountId, inode: scope.ino } }
  const processTable = {
    getProcess: () => ({ fds: { heldEntries: () => [{ ofd: { resource: directory } }] } }),
  }
  const registry = new SocketScopeRegistry(engine, processTable as unknown as FsContextTable)
  return { engine, root, registry }
}

const caller = { uid: 0, gid: 0, groups: [], contextKey: 7, umask: 0 }

test("a socket scope stays bound to the authenticated directory across a rename", async () => {
  const { engine, root, registry } = await socketFixture()
  const { handle } = await registry.openDirHandle("/scope")
  // Any path re-walk during admission sees the directory renamed and a decoy in its place.
  const openRoot = engine.openRoot.bind(engine)
  let swapped = false
  engine.openRoot = async (...args: Parameters<VfsEngine["openRoot"]>) => {
    if (!swapped) {
      swapped = true
      await root.rename("scope", "moved")
      await root.mkdir("scope")
    }
    return openRoot(...args)
  }
  const { scopeId } = await registry.openScope(7, handle, caller)
  const bound = await registry.bind(scopeId, "/listener")
  expect(bound).toMatchObject({ name: "listener" })
  engine.openRoot = openRoot
  if (!swapped) {
    await root.rename("scope", "moved")
    await root.mkdir("scope")
  }
  expect((await root.stat("moved/listener", { follow: false })).kind).toBe("socket")
  expect(await rejection(root.stat("scope/listener"))).toMatchObject({ errno: Errno.ENOENT })
  await registry.closeAll()
  await root.close()
})

test("socket unlink keeps a replacement created after its identity check", async () => {
  const { engine, root, registry } = await socketFixture()
  const { handle } = await registry.openDirHandle("/scope")
  const { scopeId } = await registry.openScope(7, handle, caller)
  const bound = await registry.bind(scopeId, "/listener")
  if ("error" in bound) throw new Error(`bind failed: ${bound.error}`)
  const parent = await engine.openRoot("/scope")
  const racing = new Proxy(parent, {
    get: (target, key) => {
      if (key === "stat") {
        return async (...args: Parameters<typeof target.stat>) => {
          const observed = await target.stat(...args)
          await target.unlink("listener")
          await engine.createSocketNode(encode("/scope/listener"))
          return observed
        }
      }
      const value: unknown = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  expect(await unlinkSocketEntry(racing, encode("listener"), BigInt(bound.binding.ino))).toBe(false)
  const survivor = await root.stat("scope/listener", { follow: false })
  expect(survivor.kind).toBe("socket")
  expect(Number(survivor.ino)).not.toBe(bound.binding.ino)
  await parent.close()
  await registry.closeAll()
  await root.close()
})

async function stageText(root: RootedFilesystem, text: string) {
  const stage = await root.stageFile()
  await stage.write(encode(text))
  await stage.finish()
  return stage
}

test("runtime.filesystem.root serves Spec §12 roots from the kernel Worker", async () => {
  const Kernel = kernelWorkerClass()
  const runtime = runtimeWith(new Kernel())
  const root = await runtime.filesystem.root("/")
  await root.mkdir("dir")
  const first = await root.replaceFile("dir/file", await stageText(root, "one"), {
    operation: "op-1",
    durability: "visible",
  })
  expect(first.durability).toBe("visible")
  const second = await root.replaceFile("dir/file", await stageText(root, "two"), {
    operation: "op-2",
    durability: "visible",
    ifVersion: first.version,
  })
  const stale = await rejection(
    root.replaceFile("dir/file", await stageText(root, "three"), {
      operation: "op-3",
      durability: "visible",
      ifVersion: first.version,
    }),
  )
  expect(stale).toBeInstanceOf(VfsErrnoError)
  const read = await root.readFile("dir/file")
  expect(new TextDecoder().decode(read.bytes)).toBe("two")
  expect(read.version.file).toBe(second.version.file)
  const names: string[] = []
  for await (const page of root.readdir("dir")) {
    for (const entry of page) names.push(new TextDecoder().decode(entry.name))
  }
  expect(names).toEqual(["file"])
  const file = await root.open("dir/file", { access: "read" })
  const into = new Uint8Array(3)
  expect(await file.read(into, { offset: 0n })).toBe(3)
  expect(new TextDecoder().decode(into)).toBe("two")
  await file.close()
  expect(await rejection(file.stat())).toMatchObject({ errno: Errno.EBADF })
  expect((await runtime.filesystem.sync()).length).toBeGreaterThan(0)
  await root.close()
})

test("durable publication returns a durable receipt and reconciles", async () => {
  const Kernel = kernelWorkerClass()
  const fake = new Kernel()
  const runtime = runtimeWith(fake)
  await runtime.filesystem.ready()
  await mountMemoryDisk(Reflect.get(fake.kernel, "engine") as VfsEngine, "/disk")
  const disk = await runtime.filesystem.root("/disk")
  const published = await disk.replaceFile("saved", await stageText(disk, "kept"), {
    operation: "op-durable",
    durability: "durable",
  })
  expect(published.receipt.kind).toBe("durable")
  expect(published.receipt.operation).toBe("op-durable")
  expect(await runtime.filesystem.reconcile(disk.volume, "op-durable")).toMatchObject({
    status: "committed",
  })
  const tmp = await runtime.filesystem.root("/tmp")
  const refused = await rejection(
    tmp.replaceFile("x", await stageText(tmp, "x"), { operation: "op-tmp", durability: "durable" }),
  )
  expect(refused).toMatchObject({ errno: Errno.ENOTSUP })
  await tmp.close()
  await disk.close()
})

test("runtime.mounts lists, mounts, binds and unmounts", async () => {
  const Kernel = kernelWorkerClass()
  const runtime = runtimeWith(new Kernel())
  await runtime.filesystem.ready()
  const at = (path: string) => (info: { at: Uint8Array }) =>
    new TextDecoder().decode(info.at) === path
  const tmp = runtime.mounts.list().find(at("/tmp"))
  expect(tmp?.type).toBe("tmpfs")
  expect(((await runtime.filesystem.stat("/tmp"))?.mode ?? 0) & 0o7777).toBe(0o1777)
  const mounted = await runtime.mounts.mount({ at: "/mnt", type: "tmpfs", createMountPoint: true })
  expect(runtime.mounts.list().some(at("/mnt"))).toBe(true)
  const root = await runtime.filesystem.root("/")
  await root.mkdir("bound")
  await root.mkdir("source")
  const source = await runtime.filesystem.root("/source")
  const bound = await runtime.mounts.bind(source, "/bound", { readOnly: true })
  expect(bound).toMatchObject({ type: "bind", readOnly: true })
  await runtime.mounts.unmount(bound.id)
  await runtime.mounts.unmount(mounted.id)
  expect(runtime.mounts.list().some(at("/mnt"))).toBe(false)
  await source.close()
  await root.close()
})

test("createViewPort grants an owner-issued root to connectRuntimeView", async () => {
  const Kernel = kernelWorkerClass()
  const runtime = runtimeWith(new Kernel())
  await runtime.filesystem.writeFile("/shared/note", "hello")
  const root = await runtime.filesystem.root("/shared")
  const view = await connectRuntimeView(
    runtime.createViewPort({ filesystem: { root, writable: false } }),
  )
  const read = await view.filesystem!.readFile("note")
  expect(new TextDecoder().decode(read.bytes)).toBe("hello")
  view.disconnect()
  const forged = { volume: "x" } as unknown as RootedFilesystem
  expect(() => runtime.createViewPort({ filesystem: { root: forged, writable: true } })).toThrow(
    "owner-issued",
  )
  await root.close()
})

test("host paths resolve `..` after following symlinks", async () => {
  const fs = realWorker()
  await fs.mkdirp("/real/sub")
  await fs.mkdirp("/a")
  await fs.host.symlink("/real/sub", "/a/link")
  await fs.writeFile("/a/link/../file", "canonical")
  expect(await fs.readText("/real/file")).toBe("canonical")
  expect(await fs.readFile("/a/file")).toBeUndefined()
  expect(await fs.stat("/a/link/../file")).toMatchObject({ kind: "file" })
})

// Unmount, disposal and lane detach.

/** Fake storage and Web Locks for this realm until the test ends. */
function withBrowserStorage() {
  const storage = installFakeBrowserStorage()
  cleanup.push(() => storage.restore())
  return storage
}

/** Whether `promise` settles within `ms`: a hang fails the assertion instead of the run. */
async function settlesWithin(promise: Promise<unknown>, ms = 2_000): Promise<boolean> {
  const settled = promise.then(
    () => true,
    () => true,
  )
  const timeout = Bun.sleep(ms).then(() => false)
  return Promise.race([settled, timeout])
}

/** Poll until `ready` holds; a condition that never comes fails the test instead of hanging it. */
async function until(ready: () => boolean, what: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`)
    await Bun.sleep(1)
  }
}

async function eventually<T>(attempt: () => Promise<T>, tries = 50): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await attempt()
    } catch (error) {
      if (i >= tries) throw error
      await Bun.sleep(10)
    }
  }
}

const diskMount = (workspace: string, at: string) =>
  ({ at, type: "diskfs", workspace, createMountPoint: true }) as const

/** Issue a workspace through the catalog: runtime mounts accept only catalog ids. */
async function issuedWorkspace(name: string): Promise<string> {
  return (await createBrowserWorkspacesApi().create({ name })).id
}

test("a visible write survives an immediate unmount", async () => {
  withBrowserStorage()
  const runtime = runtimeWith(new (kernelWorkerClass())())
  await runtime.filesystem.ready()
  const workspace = await issuedWorkspace("unmount-ws")
  const mounted = await runtime.mounts.mount(diskMount(workspace, "/mnt"))
  await runtime.filesystem.writeFile("/mnt/file", "kept")
  await runtime.mounts.unmount(mounted.id)
  await runtime.mounts.mount(diskMount(workspace, "/again"))
  expect(await runtime.filesystem.readText("/again/file")).toBe("kept")
})

test("a disk close failure rejects unmount and clears the page mount table", async () => {
  withBrowserStorage()
  const workspace = await issuedWorkspace("unmount-close-fails")
  const spec = diskMount(workspace, "/mnt")
  const { fs, mounted } = await workspaceFilesystem([{ at: "/", type: "tmpfs" }, spec])
  const mount = fs.mounts.list().find(({ volume }) => volume === `diskfs:${workspace}`)!
  await fs.writeFile("/mnt/kept.txt", "kept")

  const disk = mounted[0]!
  mounted[0] = {
    ...disk,
    closeDisk: async () => {
      await disk.closeDisk()
      throw new VfsErrnoError(Errno.EIO, "disk close failed")
    },
  }

  const failed = await rejection(fs.mounts.unmount(mount.id))
  expect(failed).toMatchObject({ errno: Errno.EIO, message: "disk close failed" })
  expect(fs.mounts.list()).not.toContainEqual(mount)

  const reopened = await fs.mounts.mount(spec)
  expect(reopened.id).not.toBe(mount.id)
  expect(await fs.readText("/mnt/kept.txt")).toBe("kept")
})

test("a busy unmount keeps the mount in the page table", async () => {
  const fs = realWorker()
  const mount = await fs.mounts.mount({ at: "/mnt", type: "tmpfs", createMountPoint: true })
  const root = await fs.root("/mnt")
  try {
    expect(await rejection(fs.mounts.unmount(mount.id))).toMatchObject({ errno: Errno.EBUSY })
    expect(fs.mounts.list()).toContainEqual(mount)
  } finally {
    await root.close()
  }
})

test("a replacement mounted while the removed disk closes survives the refresh", async () => {
  withBrowserStorage()
  const workspace = await issuedWorkspace("unmount-replaced")
  const spec = diskMount(workspace, "/mnt")
  const { fs, mounted } = await workspaceFilesystem([{ at: "/", type: "tmpfs" }, spec])
  const mount = fs.mounts.list().find(({ volume }) => volume === `diskfs:${workspace}`)!
  const closing = gate()
  const reportFailure = gate()
  const disk = mounted[0]!
  mounted[0] = {
    ...disk,
    closeDisk: async () => {
      await disk.closeDisk()
      closing.open()
      await reportFailure.promise
      throw new VfsErrnoError(Errno.EIO, "old disk close failed")
    },
  }

  const removing = rejection(fs.mounts.unmount(mount.id))
  try {
    await closing.promise
    const replacement = await fs.mounts.mount(spec)
    reportFailure.open()
    expect(await removing).toMatchObject({ errno: Errno.EIO, message: "old disk close failed" })
    expect(fs.mounts.list()).toContainEqual(replacement)
    expect(fs.mounts.list()).not.toContainEqual(mount)
  } finally {
    reportFailure.open()
    await removing
  }
})

test("reported worker death rejects a pending unmount and invalidates the mount table", async () => {
  withBrowserStorage()
  const workspace = await issuedWorkspace("unmount-worker-died")
  const spec = diskMount(workspace, "/mnt")
  const { fs, fake, mounted } = await workspaceFilesystem([{ at: "/", type: "tmpfs" }, spec])
  const snapshot = fs.mounts.list()
  const mount = snapshot.find(({ volume }) => volume === `diskfs:${workspace}`)!
  const closing = gate()
  const finishClose = gate()
  const disk = mounted[0]!
  mounted[0] = {
    ...disk,
    closeDisk: async () => {
      closing.open()
      await finishClose.promise
      await disk.closeDisk()
    },
  }

  const removing = rejection(fs.mounts.unmount(mount.id))
  try {
    await closing.promise
    fake.onerror?.({ message: "kernel worker stopped" } as ErrorEvent)
    const lost = fs.host.failure
    expect(lost).toBeInstanceOf(VfsOwnerLostError)
    expect(await removing).toBe(lost)
    expect(mountListOutcome(fs)).toBe(lost)
    expect(await rejection(fs.mounts.unmount(mount.id))).toBe(lost)
  } finally {
    finishClose.open()
    await fake.kernel.dispose()
  }
})

test.each(["before", "after"] as const)(
  "owner loss invalidates a delayed refresh delivered %s the notice",
  async (order) => {
    withBrowserStorage()
    const retiring = await issuedWorkspace("failed-unmount")
    const { fs, fake, mounted } = await workspaceFilesystem([
      { at: "/", type: "tmpfs" },
      diskMount(retiring, "/retiring"),
    ])
    const oldMount = fs.mounts.list().find(({ volume }) => volume === `diskfs:${retiring}`)!
    const disk = mounted[0]!
    mounted[0] = {
      ...disk,
      closeDisk: async () => {
        await disk.closeDisk()
        throw new VfsErrnoError(Errno.EIO, "retiring disk close failed")
      },
    }
    const loss = gate()
    fs.onOwnershipLost = () => loss.open()
    const refreshPosted = gate()
    let refreshId: number | undefined
    let heldReply: MessageEvent | undefined
    const handleRequest = fake.kernel.handleRequest.bind(fake.kernel)
    fake.kernel.handleRequest = (req, ...rest) => {
      if (req.type === "mountList") refreshId = req.id
      return handleRequest(req, ...rest)
    }
    const receive = fake.onmessage!
    const deliverRefresh = () => {
      const reply = heldReply
      heldReply = undefined
      if (reply) receive(reply)
    }
    fake.onmessage = (event) => {
      if (refreshId !== undefined && event.data.id === refreshId) {
        heldReply = event
        refreshPosted.open()
        return
      }
      receive(event)
    }

    const removing = rejection(fs.mounts.unmount(oldMount.id))
    expect(await settlesWithin(refreshPosted.promise)).toBe(true)
    expect(heldReply?.data).toMatchObject({ ok: true })
    if (order === "before") {
      deliverRefresh()
      await removing
      expect(fs.mounts.list()).not.toContainEqual(oldMount)
    }
    fake.deliver({ type: "owner-lost", message: "storage is gone" })
    expect(await settlesWithin(loss.promise)).toBe(true)
    const lost = fs.host.failure
    expect(lost).toBeInstanceOf(VfsOwnerLostError)
    expect(mountListOutcome(fs)).toBe(lost)
    if (order === "after") deliverRefresh()
    expect(await removing).toMatchObject({
      errno: Errno.EIO,
      message: "retiring disk close failed",
    })
    expect(mountListOutcome(fs)).toBe(lost)
    expect(Reflect.get(fs.host, "mountTable")).toEqual([])
  },
)

test("a detached disk serves open files until the last one closes", async () => {
  withBrowserStorage()
  const runtime = runtimeWith(new (kernelWorkerClass())())
  await runtime.filesystem.ready()
  const workspace = await issuedWorkspace("detach-ws")
  const mounted = await runtime.mounts.mount(diskMount(workspace, "/mnt"))
  await runtime.filesystem.writeFile("/mnt/file", "held")
  const root = await runtime.filesystem.root("/mnt")
  const file = await root.open("file", { access: "read" })
  await runtime.mounts.unmount(mounted.id, { detach: true })
  const into = new Uint8Array(4)
  expect(await file.read(into, { offset: 0n })).toBe(4)
  expect(new TextDecoder().decode(into)).toBe("held")
  // The detached volume still holds its disk, and with it the workspace lock.
  const busy = await rejection(runtime.mounts.mount(diskMount(workspace, "/again")))
  expect(busy).toMatchObject({ code: "WORKSPACE_BUSY" })
  await file.close()
  await root.close()
  await eventually(() => runtime.mounts.mount(diskMount(workspace, "/again")))
  expect(await runtime.filesystem.readText("/again/file")).toBe("held")
})

test("an idle rooted watch never blocks drain or disposal", async () => {
  const runtime = runtimeWith(new (kernelWorkerClass())())
  const root = await runtime.filesystem.root("/")
  const parked = root.watch()[Symbol.asyncIterator]().next()
  await Bun.sleep(10)
  expect(await settlesWithin(runtime.filesystem.drain())).toBe(true)
  expect(await settlesWithin(runtime.dispose())).toBe(true)
  expect(await settlesWithin(parked)).toBe(true)
})

test("disposal cancels a startup waiting on a busy workspace", async () => {
  const { locks } = withBrowserStorage()
  const workspace = await issuedWorkspace("busy-ws")
  const holder = gate()
  void locks.request(`waffle-diskfs-lock-${workspace}`, {}, () => holder.promise)
  cleanup.push(() => holder.open())
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace }],
    workspaceOwnership: { onBusy: "wait" },
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())
  await Bun.sleep(20)
  expect(runtime.filesystem.state.status).toBe("opening")
  expect(await settlesWithin(runtime.dispose())).toBe(true)
  expect(runtime.disposed).toBe(true)
})

/** A connected lane whose kernel side is running a request until `active` opens. */
async function laneWithActiveRequest() {
  const { fs, fake } = inRealm()
  await fs.ready()
  const identity = fs.createIdentity()
  fs.connect(identity)
  await fs.drain()
  const dispatcher = Reflect.get(fake.kernel, "dispatcher") as VfsKernelDispatcher
  const lanes = Reflect.get(dispatcher, "attached") as Map<number, { activeTask?: Promise<void> }>
  const active = gate()
  lanes.get(identity.laneId)!.activeTask = active.promise
  return { fs, fake, identity, dispatcher, lanes, active }
}

test("a repeated lane detach waits for the lane's active request", async () => {
  const { identity, dispatcher, active } = await laneWithActiveRequest()
  const order: string[] = []
  const revoke = dispatcher.detachLaneSettled(identity.laneId).then(() => order.push("revoke"))
  const quiesce = dispatcher.detachLaneSettled(identity.laneId).then(() => order.push("quiesce"))
  await Bun.sleep(10)
  expect(order).toEqual([])
  active.open()
  await Promise.all([revoke, quiesce])
  expect(order).toEqual(["revoke", "quiesce"])
})

/** Settles once the kernel's own exit of `pid` settled, before the page hears of it. */
function kernelExitSettled(processTable: FsContextTable, pid: number): Promise<unknown> {
  const exitProcess = processTable.exitProcess.bind(processTable)
  const settled = Promise.withResolvers<void>()
  processTable.exitProcess = (target) => {
    const exit = exitProcess(target)
    if (target === pid) void exit.then(settled.resolve, settled.resolve)
    return exit
  }
  return settled.promise
}

for (const detached of ["the exit retired", "a revoke detached first"] as const)
  test(`an exit acknowledgement waits for the request running on a lane ${detached}`, async () => {
    const { fs, fake, identity, lanes, active } = await laneWithActiveRequest()
    const processTable = Reflect.get(fake.kernel, "processTable") as FsContextTable
    if (detached === "a revoke detached first") {
      fs.revoke(identity)
      await until(() => !lanes.has(identity.laneId), "the revoke's detach")
    }
    const host = Reflect.get(fs, "host") as { exitProcess(pid: number): Promise<void> }
    const kernelExit = kernelExitSettled(processTable, identity.contextKey)
    let acknowledged = false
    const exit = host.exitProcess(identity.contextKey).then(() => {
      acknowledged = true
    })
    // The kernel finished its own exit, and an acknowledgement would have crossed by now.
    await kernelExit
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The request may still write the lane: the page must not take the lane back yet.
    expect(lanes.has(identity.laneId)).toBe(false)
    expect(acknowledged).toBe(false)
    active.open()
    await exit
    expect(acknowledged).toBe(true)
  })

test("quiesce reports a kernel release failure", async () => {
  const { fs, fake } = inRealm()
  await fs.ready()
  const identity = fs.createIdentity()
  fs.connect(identity)
  await fs.drain()
  const processTable = Reflect.get(fake.kernel, "processTable") as FsContextTable
  processTable.exitProcess = () => Promise.reject(new Error("exit failed"))
  expect(String(await rejection(fs.quiesce(identity)))).toContain("exit failed")
})

test("a throwing watch callback cannot skip the crash fence", async () => {
  const { fs, fake } = inRealm()
  await fs.ready()
  const lane = fs.connect(fs.createIdentity())
  let lost = 0
  fs.onOwnershipLost = () => lost++
  const watch = fs.watch("/", {
    onBatch: () => {
      throw new Error("listener bug")
    },
  })
  const listeners = Reflect.get(fs.host, "watchListeners") as Map<number, unknown>
  while (listeners.size === 0) await Bun.sleep(1)
  fake.onerror?.({ message: "kernel crashed" } as ErrorEvent)
  expect(fs.ownershipLost).toBe(true)
  expect(lost).toBe(1)
  expect(Atomics.load(new Int32Array(lane.sab, 0, 64), WORD_STATE)).toBe(LaneState.OWNER_LOST)
  expect(await settlesWithin(watch.closed)).toBe(true)
})

// Opening an OPFS disk locks the process-wide OPFS handle budget: run in a separate process.
const KERNEL_OPFS_LOST_PROBE = `
const [sharedFsModule, fixtureModule] = process.argv.slice(1);
const { SharedFilesystem } = await import(sharedFsModule);
const { kernelWorkerClass, useKernelWorkerLocation } = await import(fixtureModule);
useKernelWorkerLocation();
const fixtures = "file://" + fixtureModule;
const { attachOpfsIoWorkerPort } = await import(new URL("../../vfs/diskfs/opfs-io-worker.ts", fixtures).href);
const { FakeOpfsDirectory } = await import(new URL("../../../../tools/waffle-sim/origin/opfs.ts", fixtures).href);
const { FakeLocks } = await import(new URL("../../../../tools/waffle-sim/origin/locks.ts", fixtures).href);
const opfsRoot = new FakeOpfsDirectory();
const locks = new FakeLocks();
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { ...globalThis.navigator, locks, storage: { getDirectory: async () => opfsRoot } },
});
const spawned = [];
/** Page-created OPFS I/O Workers; one built with \`serve\` answers its port in this realm. */
globalThis.Worker = class {
  static serve = false;
  listeners = new Map();
  terminated = false;
  constructor() { spawned.push(this); }
  addEventListener(type, listener) { this.listeners.set(type, (this.listeners.get(type) ?? []).concat(listener)); }
  removeEventListener() {}
  postMessage(message) { if (globalThis.Worker.serve && message?.port) attachOpfsIoWorkerPort(message.port, message.trims); }
  terminate() { this.terminated = true; for (const listener of this.listeners.get("close") ?? []) listener({isTrusted:true}); }
  fail() { for (const listener of this.listeners.get("error") ?? []) listener(new Event("error")); }
};
const outcome = (error) => error.errno ?? error.constructor.name;
const Kernel = kernelWorkerClass();
async function probe(name, afterReady) {
  globalThis.Worker.serve = afterReady;
  let lost = 0;
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: () => new Kernel(), opfsIo: () => new Worker() });
  fs.onOwnershipLost = () => lost++;
  const mounting = fs.ready().then(() => "mounted", outcome);
  while (spawned.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  const io = spawned.pop();
  if (afterReady) await mounting;
  io.fail();
  const mount = await mounting;
  const deadline = Date.now() + 1000;
  while (afterReady && !fs.ownershipLost && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  const later = await fs.stat("/").then(() => "resolved", outcome);
  const seen = { mount, later, lost, ownershipLost: fs.ownershipLost, terminated: io.terminated };
  await fs.dispose().catch(() => {});
  return seen;
}
const startup = await probe("lost-at-startup", false);
const running = await probe("lost-while-running", true);
console.log(JSON.stringify({ startup, running }));
process.exit(0);
`

test("a lost page-created OPFS worker fails startup with EIO, and fences a running runtime", async () => {
  const sharedFs = fileURLToPath(new URL("../browser/shared-fs.ts", import.meta.url))
  const fixture = fileURLToPath(new URL("./fixtures/runtime-kernel-worker.ts", import.meta.url))
  const probe = Bun.spawn([process.execPath, "-e", KERNEL_OPFS_LOST_PROBE, sharedFs, fixture], {
    stdout: "pipe",
    stderr: "inherit",
  })
  const output = await new Response(probe.stdout).text()
  expect(await probe.exited).toBe(0)
  expect(JSON.parse(output)).toEqual({
    // Either way the kernel stops the lost I/O Worker; at startup it does so before init answers.
    startup: {
      mount: Errno.EIO,
      later: Errno.EIO,
      lost: 0,
      ownershipLost: false,
      terminated: true,
    },
    running: {
      mount: "mounted",
      later: "VfsOwnerLostError",
      lost: 1,
      ownershipLost: true,
      terminated: true,
    },
  })
})

test("a host overwrite needs write permission on the file, not its directory", async () => {
  const { fs } = inRealm()
  await fs.ready()
  await fs.writeFile("/open/readonly", "v1")
  await fs.writeFile("/sealed/writable", "v1")
  const root = await fs.root("/")
  await root.chmod("open/readonly", 0o444)
  await root.chmod("sealed", 0o555)
  const refused = await rejection(fs.writeFile("/open/readonly", "v2"))
  expect(refused).toMatchObject({ errno: Errno.EACCES })
  expect(await fs.readText("/open/readonly")).toBe("v1")
  await fs.writeFile("/sealed/writable", "v2")
  expect(await fs.readText("/sealed/writable")).toBe("v2")
  // Creating a file still needs a writable directory.
  expect(await rejection(fs.writeFile("/sealed/new", "x"))).toMatchObject({ errno: Errno.EACCES })
  await root.close()
})

test("a refused disk mount releases the workspace lock", async () => {
  withBrowserStorage()
  const runtime = runtimeWith(new (kernelWorkerClass())())
  await runtime.filesystem.ready()
  const workspace = await issuedWorkspace("refused-ws")
  const missing = { ...diskMount(workspace, "/missing/sub"), createMountPoint: false }
  const refused = await rejection(runtime.mounts.mount(missing))
  expect(refused).toMatchObject({ errno: Errno.ENOENT })
  const mounted = await runtime.mounts.mount(diskMount(workspace, "/mnt"))
  expect(mounted.type).toBe("diskfs")
})

test("a disposed runtime leaves its workspace to the next owner, durable writes included", async () => {
  withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const workspace = await workspaces.create({ name: "main" })
  const Kernel = kernelWorkerClass()
  const runtime = await createRuntime({
    mounts: [
      { at: "/", type: "diskfs", workspace: workspace.id },
      { at: "/tmp", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
    ],
    workspaceOwnership: { onBusy: "error", reloadGraceMs: 50 },
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())
  let lost = 0
  runtime.filesystem.onOwnershipLost = () => lost++
  const root = await runtime.filesystem.root("/")
  await root.mkdir("workspace")
  const project = await runtime.filesystem.root("/workspace")
  const saved = await project.replaceFile("hello.ts", await stageText(project, "hello = 1"), {
    operation: crypto.randomUUID(),
    durability: "durable",
  })
  expect(saved.receipt.kind).toBe("durable")
  // A second owner is refused while this runtime holds the workspace.
  const busy = await rejection(workspaces.open(workspace.id, { writable: false }))
  expect(busy).toMatchObject({ errno: Errno.EBUSY })
  await runtime.dispose()
  expect(lost).toBe(0)
  const session = await workspaces.open(workspace.id, { writable: false })
  const read = await session.filesystem.readFile("workspace/hello.ts")
  expect(new TextDecoder().decode(read.bytes)).toBe("hello = 1")
  await session.close()
})

/** A runtime whose root is the `workspace` diskfs volume, on the in-realm kernel. */
function workspaceRuntime(
  workspace: string,
  workspaceOwnership: NonNullable<Parameters<typeof createRuntime>[0]>["workspaceOwnership"],
): Runtime {
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace }],
    workspaceOwnership,
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())
  return runtime
}

test("reloadGraceMs waits for a reloading owner, then fails busy", async () => {
  const { locks } = withBrowserStorage()
  const workspace = await issuedWorkspace("reload-ws")
  const unloading = gate()
  void locks.request(`waffle-diskfs-lock-${workspace}`, {}, () => unloading.promise)
  const reloaded = workspaceRuntime(workspace, { onBusy: "error", reloadGraceMs: 2_000 })
  await Bun.sleep(20)
  unloading.open()
  await reloaded.filesystem.ready()
  await reloaded.dispose()
  const holder = gate()
  void locks.request(`waffle-diskfs-lock-${workspace}`, {}, () => holder.promise)
  cleanup.push(() => holder.open())
  const refused = workspaceRuntime(workspace, { onBusy: "error", reloadGraceMs: 30 })
  expect(await rejection(refused.filesystem.ready())).toMatchObject({ code: "WORKSPACE_BUSY" })
})

test("an aborted ownership signal abandons a waiting startup", async () => {
  const { locks } = withBrowserStorage()
  const workspace = await issuedWorkspace("abandon-ws")
  const holder = gate()
  void locks.request(`waffle-diskfs-lock-${workspace}`, {}, () => holder.promise)
  cleanup.push(() => holder.open())
  const abandon = new AbortController()
  const runtime = workspaceRuntime(workspace, { onBusy: "wait", signal: abandon.signal })
  await Bun.sleep(20)
  abandon.abort(new Error("page left"))
  expect(String(await rejection(runtime.filesystem.ready()))).toContain("page left")
  expect(await settlesWithin(runtime.dispose())).toBe(true)
})

test("retained roots and open files reject after disposal", async () => {
  const fake = new (kernelWorkerClass())()
  // A terminated Worker answers nothing: a call that reaches it would hang.
  const deliver = fake.postMessage.bind(fake)
  let terminated = false
  fake.terminate = () => {
    terminated = true
  }
  fake.postMessage = (message) => {
    if (!terminated) deliver(message)
  }
  const runtime = runtimeWith(fake)
  await runtime.filesystem.writeFile("/kept", "x")
  const root = await runtime.filesystem.root("/")
  const file = await root.open("kept", { access: "read" })
  await runtime.dispose()
  expect(terminated).toBe(true)
  const stat = rejection(root.stat("/"))
  const read = rejection(file.read(new Uint8Array(1)))
  expect(await settlesWithin(stat, 500)).toBe(true)
  expect(await stat).toMatchObject({ errno: Errno.EBADF })
  expect(await read).toMatchObject({ errno: Errno.EBADF })
})

test("a scoped socket bind with a trailing slash fails ENOENT, as on Linux", async () => {
  const { root, registry } = await socketFixture()
  const { handle } = await registry.openDirHandle("/scope")
  const { scopeId } = await registry.openScope(7, handle, caller)
  expect(await registry.bind(scopeId, "/sock/")).toEqual({ error: WASI_ENOENT })
  expect(await rejection(root.stat("scope/sock"))).toMatchObject({ errno: Errno.ENOENT })
  await registry.closeAll()
  await root.close()
})

// Disposal admission fences and multi-workspace commits.

/** Read `path` from a fresh read-only session of `workspace`, or the errno it fails with. */
async function readFromSession(
  workspaces: ReturnType<typeof createBrowserWorkspacesApi>,
  workspace: string,
  path: string,
): Promise<string | number> {
  const session = await workspaces.open(workspace, { writable: false })
  try {
    const read = await session.filesystem.readFile(path)
    return new TextDecoder().decode(read.bytes)
  } catch (error) {
    if (error instanceof VfsErrnoError) return error.errno
    throw error
  } finally {
    await session.close()
  }
}

test("disposal cancels a dynamic mount waiting on a busy workspace", async () => {
  const { locks } = withBrowserStorage()
  const workspace = await issuedWorkspace("busy-mount-ws")
  const lockName = `waffle-diskfs-lock-${workspace}`
  const holder = gate()
  void locks.request(lockName, {}, () => holder.promise)
  cleanup.push(() => holder.open())
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workspaceOwnership: { onBusy: "wait" },
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())
  await runtime.filesystem.ready()
  const mounting = rejection(runtime.mounts.mount(diskMount(workspace, "/busy")))
  // Cancel only once the mount's own lock request waits behind the holder.
  expect(await settlesWithin(locks.whenQueued(lockName))).toBe(true)
  expect(await settlesWithin(runtime.dispose())).toBe(true)
  expect(runtime.disposed).toBe(true)
  expect(await settlesWithin(mounting)).toBe(true)
  expect(await mounting).toMatchObject({ errno: Errno.ECANCELED })
  expect(locks.abandoned).toEqual([lockName])
})

test("once disposal begins, no guest lane or RuntimeView write reaches its commit", async () => {
  withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const workspace = await workspaces.create({ name: "fenced" })
  // Runs once, at the start of the kernel's next join of admitted work.
  let beforeJoin: (() => Promise<void>) | undefined
  const joinAdmitted = async (join: () => Promise<void>) => {
    const hook = beforeJoin
    beforeJoin = undefined
    await hook?.()
    return join()
  }
  const fake = new (kernelWorkerClass({ host: { joinAdmitted } }))()
  const fs = new SharedFilesystem({
    mounts: [{ at: "/", type: "diskfs", workspace: workspace.id }],
    worker: () => fake as unknown as Worker,
    opfsIo: testOpfsWorker,
  })
  cleanup.push(() => fs.dispose())
  await fs.ready()
  const root = await fs.root("/")
  await root.chmod(".", 0o777)
  const lane = fs.connect(fs.createIdentity())
  await fs.drain()
  const guest = new VfsGuestClient({
    laneId: lane.laneId,
    sab: lane.sab,
    doorbellPort: lane.port,
    ownerEpoch: lane.ownerEpoch,
    caller: lane.caller,
  })
  await guest.mkdir("/guest-before")
  const view = await connectRuntimeView(fs.createViewPort({ filesystem: { root, writable: true } }))
  await view.filesystem!.mkdir("view-before")
  // Both writes arrive once the kernel's disposal refuses new work, before it joins what it admitted.
  let late: Promise<unknown>[] = []
  const armed = async () => {
    late = [rejection(guest.mkdir("/guest-late")), rejection(view.filesystem!.mkdir("view-late"))]
    await Bun.sleep(20)
  }
  // The page drains the kernel first, which joins admitted work too: arm only its disposal.
  hookKernelRequests(fake.kernel).onRequest = (req) => {
    if (req.type === "dispose") beforeJoin = armed
  }
  await fs.dispose()
  expect(late).toHaveLength(2)
  expect(await settlesWithin(Promise.all(late))).toBe(true)
  for (const refused of await Promise.all(late)) expect(refused).toBeInstanceOf(Error)
  const session = await workspaces.open(workspace.id, { writable: false })
  expect((await session.filesystem.stat("guest-before")).kind).toBe("directory")
  expect((await session.filesystem.stat("view-before")).kind).toBe("directory")
  expect(await rejection(session.filesystem.stat("guest-late"))).toMatchObject({
    errno: Errno.ENOENT,
  })
  expect(await rejection(session.filesystem.stat("view-late"))).toMatchObject({
    errno: Errno.ENOENT,
  })
  await session.close()
})

test("disposal commits the visible writes of every workspace", async () => {
  withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const first = await workspaces.create({ name: "first" })
  const second = await workspaces.create({ name: "second" })
  const Kernel = kernelWorkerClass()
  const fs = new SharedFilesystem({
    mounts: [
      { at: "/", type: "diskfs", workspace: first.id },
      { at: "/b", type: "diskfs", workspace: second.id, createMountPoint: true },
    ],
    worker: () => new Kernel() as unknown as Worker,
    opfsIo: testOpfsWorker,
  })
  cleanup.push(() => fs.dispose())
  await fs.ready()
  for (const path of ["/", "/b"]) {
    const root = await fs.root(path)
    await root.chmod(".", 0o777)
    await root.close()
  }
  await fs.writeFile("/a.txt", "first")
  await fs.writeFile("/b/keep.txt", "kept")
  await fs.dispose()
  expect(await readFromSession(workspaces, first.id, "a.txt")).toBe("first")
  expect(await readFromSession(workspaces, second.id, "keep.txt")).toBe("kept")
})

test("concurrent detaches retire a shared disk once and keep the other disk registered", async () => {
  withBrowserStorage()
  const shared = await issuedWorkspace("detach-shared")
  const other = await issuedWorkspace("detach-other")
  const { fs, fake, mounted } = await workspaceFilesystem([
    { at: "/", type: "tmpfs" },
    diskMount(shared, "/source"),
    diskMount(other, "/other"),
  ])
  const source = fs.mounts.list().find(({ volume }) => volume === `diskfs:${shared}`)!
  const root = await fs.root("/source")
  await fs.mkdirp("/bind")
  const bind = await fs.mounts.bind(root, "/bind", { readOnly: false })
  await root.close()

  const record = mounted[0]!
  const transportClosed = gate()
  let closes = 0
  mounted[0] = {
    ...record,
    closeDisk: async () => {
      closes++
      await record.closeDisk()
      transportClosed.open()
    },
  }
  const engine = Reflect.get(fake.kernel, "engine") as VfsEngine
  const remove = engine.unmount.bind(engine)
  const bothRemoved = gate()
  let removed = 0
  engine.unmount = async (id, options) => {
    await remove(id, options)
    if (id !== source.id && id !== bind.id) return
    if (++removed === 2) bothRemoved.open()
    await bothRemoved.promise
  }
  const detaching = Promise.all([
    fs.mounts.unmount(source.id, { detach: true }),
    fs.mounts.unmount(bind.id, { detach: true }),
  ])
  try {
    expect(await settlesWithin(detaching)).toBe(true)
    await detaching
    expect(await settlesWithin(transportClosed.promise)).toBe(true)
    expect(closes).toBe(1)
    expect(mounted.map(({ driver }) => driver.volumeId)).toEqual([`diskfs:${other}`])
  } finally {
    bothRemoved.open()
  }
})

test("a normal unmount does not wait on a detached bind's open file", async () => {
  withBrowserStorage()
  const runtime = runtimeWith(new (kernelWorkerClass())())
  await runtime.filesystem.ready()
  const workspace = await issuedWorkspace("bind-ws")
  const mounted = await runtime.mounts.mount(diskMount(workspace, "/m"))
  await runtime.filesystem.writeFile("/m/file", "bound")
  await runtime.filesystem.mkdirp("/b")
  const source = await runtime.filesystem.root("/m")
  const bound = await runtime.mounts.bind(source, "/b", { readOnly: false })
  await source.close()
  const viaBind = await runtime.filesystem.root("/b")
  const file = await viaBind.open("file", { access: "read" })
  await runtime.mounts.unmount(bound.id, { detach: true })
  expect(await settlesWithin(runtime.mounts.unmount(mounted.id))).toBe(true)
  expect(runtime.mounts.list().some((info) => info.id === mounted.id)).toBe(false)
  const into = new Uint8Array(5)
  expect(await file.read(into, { offset: 0n })).toBe(5)
  expect(new TextDecoder().decode(into)).toBe("bound")
  // The open file still holds the disk, and with it the workspace lock.
  const busy = await rejection(runtime.mounts.mount(diskMount(workspace, "/again")))
  expect(busy).toMatchObject({ code: "WORKSPACE_BUSY" })
  await file.close()
  await viaBind.close()
  await eventually(() => runtime.mounts.mount(diskMount(workspace, "/again")))
  expect(await runtime.filesystem.readText("/again/file")).toBe("bound")
})

test("filesystemBudget accepts only the enforced tmpfsBytes", async () => {
  // @ts-expect-error Budgets the kernel does not enforce are not accepted.
  const unenforced: Parameters<typeof createRuntime>[0] = { filesystemBudget: { cleanBytes: 1 } }
  expect(unenforced).toBeDefined()
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystemBudget: { tmpfsBytes: 128 * 1024 },
    workers: { fs: () => new Kernel() as unknown as Worker },
  })
  cleanup.push(() => runtime.dispose())
  await runtime.filesystem.writeFile("/small", new Uint8Array(32 * 1024))
  const refused = await rejection(runtime.filesystem.writeFile("/big", new Uint8Array(256 * 1024)))
  expect(refused).toBeInstanceOf(VfsErrnoError)
  expect(await runtime.filesystem.stat("/big")).toBeUndefined()
})

// Disposal with blocked work, failed closes, and async polling.

interface MountedDisk {
  readonly driver: DiskfsDriver
  readonly closeDisk: () => Promise<void>
}

/** A diskfs-rooted runtime on the in-realm kernel, its root opened to every guest user. */
async function workspaceFilesystem(
  mounts: SharedFilesystemOptions["mounts"],
  options: SharedFilesystemOptions = {},
  kernel: KernelWorkerFakeOptions = {},
) {
  const fake = new (kernelWorkerClass(kernel))()
  const fs = new SharedFilesystem({
    ...options,
    mounts,
    opfsIo: options.opfsIo ?? testOpfsWorker,
    worker: () => fake as unknown as Worker,
  })
  cleanup.push(() => fs.dispose())
  await fs.ready()
  const root = await fs.root("/")
  await root.chmod(".", 0o777)
  await root.close()
  return { fs, fake, mounted: Reflect.get(fake.kernel, "mountedDisks") as MountedDisk[] }
}

function guestOf(fs: SharedFilesystem): VfsGuestClient {
  const lane = fs.connect(fs.createIdentity())
  return new VfsGuestClient({
    laneId: lane.laneId,
    sab: lane.sab,
    doorbellPort: lane.port,
    ownerEpoch: lane.ownerEpoch,
    caller: lane.caller,
  })
}

test("disposal unwinds a mount waiting on a lock and a guest blocked in flock", async () => {
  const { locks } = withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const workspace = await workspaces.create({ name: "blocked" })
  const elsewhere = await issuedWorkspace("elsewhere-ws")
  const elsewhereLock = `waffle-diskfs-lock-${elsewhere}`
  const holder = gate()
  void locks.request(elsewhereLock, {}, () => holder.promise)
  cleanup.push(() => holder.open())
  const { fs } = await workspaceFilesystem([{ at: "/", type: "diskfs", workspace: workspace.id }], {
    workspaceOwnership: { onBusy: "wait" },
  })
  const [holding, waiting] = [guestOf(fs), guestOf(fs)]
  await fs.drain()
  const held = await holding.open("/lock", { access: "readwrite", create: true })
  const contended = await waiting.open("/lock", { access: "readwrite" })
  await holding.flock(held, "exclusive")
  const blocked = rejection(waiting.flock(contended, "exclusive"))
  const mounting = rejection(fs.mounts.mount(diskMount(elsewhere, "/elsewhere")))
  // Dispose only once the mount's own lock request waits behind the holder.
  expect(await settlesWithin(locks.whenQueued(elsewhereLock))).toBe(true)
  expect(await settlesWithin(fs.dispose())).toBe(true)
  expect(await settlesWithin(mounting)).toBe(true)
  expect(await mounting).toMatchObject({ errno: Errno.ECANCELED })
  expect(locks.abandoned).toEqual([elsewhereLock])
  expect(await settlesWithin(blocked)).toBe(true)
  expect(await readFromSession(workspaces, workspace.id, "lock")).toBe("")
})

test("disposal rejects when a disk fails to close, and closes the others", async () => {
  const { locks } = withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const first = await workspaces.create({ name: "first" })
  const second = await workspaces.create({ name: "second" })
  const { fs, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: first.id },
    diskMount(second.id, "/b"),
  ])
  await fs.writeFile("/kept.txt", "kept")
  // Disposal closes both disks at once; only the second fails.
  const disk = mounted[1]!
  mounted[1] = {
    ...disk,
    closeDisk: async () => {
      await disk.closeDisk()
      throw new VfsErrnoError(Errno.EIO, "close failed")
    },
  }
  expect(await rejection(fs.dispose())).toMatchObject({
    message: expect.stringContaining("close failed"),
  })
  expect(locks.held(`waffle-diskfs-lock-${first.id}`)).toBe(false)
  expect(await readFromSession(workspaces, first.id, "kept.txt")).toBe("kept")
})

test("disposal rejects when its final commit fails, and still closes the disk", async () => {
  const { locks } = withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const { id } = await workspaces.create({ name: "commit-fails" })
  const { fs, mounted } = await workspaceFilesystem([{ at: "/", type: "diskfs", workspace: id }])
  const { driver } = mounted[0]!
  await driver.sync(0n)
  await fs.writeFile("/unsaved.txt", "unsaved")
  driver.sync = () => Promise.reject(new VfsErrnoError(Errno.EIO, "commit failed"))
  expect(await rejection(fs.dispose())).toMatchObject({
    errno: Errno.EIO,
    message: `Workspace ${id}: commit failed`,
  })
  expect(locks.held(`waffle-diskfs-lock-${id}`)).toBe(false)
  expect(await readFromSession(workspaces, id, "unsaved.txt")).toBe(Errno.ENOENT)
})

test("disposal commits a write made through a detached volume's open file", async () => {
  withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const first = await workspaces.create({ name: "first" })
  const second = await workspaces.create({ name: "second" })
  const { fs } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: first.id },
    { at: "/b", type: "diskfs", workspace: second.id, createMountPoint: true },
  ])
  const detached = await fs.root("/b")
  const file = await detached.open("detached.txt", { access: "write", create: true })
  const mount = fs.mounts.list().find((info) => new TextDecoder().decode(info.at) === "/b")
  await fs.mounts.unmount(mount!.id, { detach: true })
  expect(await file.write(encode("survived"), { offset: 0n })).toBe(8)
  await fs.dispose()
  expect(await readFromSession(workspaces, second.id, "detached.txt")).toBe("survived")
})

const NO_WAIT_ASYNC_PROBE = `
Reflect.deleteProperty(Atomics, "waitAsync");
const [sharedFsModule, fixtureModule, guestModule] = process.argv.slice(1);
const { SharedFilesystem } = await import(sharedFsModule);
const { kernelWorkerClass } = await import(fixtureModule);
const { VfsGuestClient } = await import(guestModule);
const Kernel = kernelWorkerClass();
const fs = new SharedFilesystem({ storage: "memory", worker: () => new Kernel() });
await fs.ready();
const lane = fs.connect(fs.createIdentity());
await fs.drain();
const guest = new VfsGuestClient({
  laneId: lane.laneId,
  sab: lane.sab,
  doorbellPort: lane.port,
  ownerEpoch: lane.ownerEpoch,
  caller: lane.caller,
});
await guest.mkdir("/tmp/made");
const made = (await guest.stat("/tmp/made")).kind;
await fs.dispose();
console.log(JSON.stringify({ waitAsync: typeof Atomics.waitAsync, made }));
process.exit(0);
`

test("async guest calls poll a timer where Atomics.waitAsync is missing", async () => {
  const modules = [
    "../browser/shared-fs.ts",
    "./fixtures/runtime-kernel-worker.ts",
    "../vfs/transport/guest-client.ts",
  ].map((path) => fileURLToPath(new URL(path, import.meta.url)))
  const probe = Bun.spawn([process.execPath, "-e", NO_WAIT_ASYNC_PROBE].concat(modules), {
    stdout: "pipe",
    stderr: "inherit",
  })
  const output = await new Response(probe.stdout).text()
  expect(await probe.exited).toBe(0)
  expect(JSON.parse(output)).toEqual({ waitAsync: "undefined", made: "directory" })
})

test("a detached volume keeps its lock until its disk closes, and disposal waits for it", async () => {
  const { locks } = withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const first = await workspaces.create({ name: "first" })
  const second = await workspaces.create({ name: "second" })
  const { fs, mounted } = await workspaceFilesystem([
    { at: "/", type: "diskfs", workspace: first.id },
    diskMount(second.id, "/b"),
  ])
  const { driver } = mounted[1]!
  const extents = Reflect.get(driver, "disk") as { close(): Promise<void> }
  const closeExtents = extents.close.bind(extents)
  const closing = gate()
  const closeStarted = gate()
  cleanup.push(() => closing.open())
  extents.close = async () => {
    closeStarted.open()
    await closing.promise
    await closeExtents()
  }
  const detached = await fs.root("/b")
  const file = await detached.open("detached.txt", { access: "write", create: true })
  const mount = fs.mounts.list().find((info) => new TextDecoder().decode(info.at) === "/b")
  await fs.mounts.unmount(mount!.id, { detach: true })
  expect(await file.write(encode("final"), { offset: 0n })).toBe(5)
  await file.close()
  // Closing the last reference releases the driver, whose disk close is held open.
  const lastReference = detached.close()
  expect(await settlesWithin(closeStarted.promise)).toBe(true)
  expect(driver.isReleased).toBe(true)
  const disposing = fs.dispose()
  expect(await settlesWithin(disposing, 20)).toBe(false)
  expect(locks.held(`waffle-diskfs-lock-${second.id}`)).toBe(true)
  closing.open()
  await lastReference
  await disposing
  expect(await readFromSession(workspaces, second.id, "detached.txt")).toBe("final")
})

// Mounts that race disposal.

/** Hold the kernel's next diskfs mount after it took its workspace lock, before it attaches. */
function holdAttach(kernel: object) {
  const engine = Reflect.get(kernel, "engine") as VfsEngine
  const mount = engine.mount.bind(engine)
  const attaching = gate()
  const resume = gate()
  let held = true
  const spy = spyOn(engine, "mount")
  const release = () => {
    if (!held) return
    held = false
    spy.mockRestore()
  }
  spy.mockImplementation(async (...args) => {
    if (args[0].type !== DriverKind.DISKFS) return mount(...args)
    release()
    attaching.open()
    await resume.promise
    return mount(...args)
  })
  cleanup.push(() => {
    release()
    resume.open()
  })
  return { attaching: attaching.promise, resume: resume.open }
}

test("a mount that finishes during disposal settles and frees its workspace", async () => {
  const { locks } = withBrowserStorage()
  const fake = new (kernelWorkerClass())()
  const fs = new SharedFilesystem({
    storage: "memory",
    opfsIo: testOpfsWorker,
    worker: () => fake as unknown as Worker,
  })
  cleanup.push(() => fs.dispose())
  await fs.ready()
  const kernel = fake.kernel
  const workspace = await issuedWorkspace("disposing-mount-ws")
  const held = holdAttach(kernel)
  const mounting = fs.mounts.mount(diskMount(workspace, "/late"))
  await held.attaching
  // The page drains before it disposes; the kernel's own disposal must hold without that.
  const disposed = kernel.dispose()
  held.resume()
  expect(await settlesWithin(disposed)).toBe(true)
  expect(await settlesWithin(mounting)).toBe(true)
  expect(locks.held(`waffle-diskfs-lock-${workspace}`)).toBe(false)
})

test("a driver whose root publication faulted never reports a later save", async () => {
  const disk = new FaultingMemoryDisk()
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, uid: 1000, gid: 1000 })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  const file = await root.open("unpublished.txt", { access: "write", create: true })
  await file.write(encode("unpublished"))
  await file.close()
  // The root write may have reached the disk before its flush failed.
  disk.faults.failMetaFlush = true
  expect(await rejection(driver.sync(0n))).toMatchObject({ errno: Errno.EIO })
  disk.faults.failMetaFlush = false
  expect(await rejection(driver.sync(0n))).toMatchObject({ errno: Errno.EIO })
  expect(await rejection(engine.syncAll(SyncCaller.PAGE))).toMatchObject({ errno: Errno.EIO })
  await root.close()
  await driver.release()
  expect(driver.isReleased).toBe(true)
})

// Cancelled OPFS opens and handle release.

test("mid-open dispose cancels a hung OPFS open and frees the workspace for a replacement", async () => {
  const storage = withBrowserStorage()
  const { locks } = storage
  let held = false
  const origGetDir = storage.opfs.getDirectoryHandle.bind(storage.opfs)
  storage.opfs.getDirectoryHandle = async (name, options) => {
    if (name === "waffle-disks" && !held) {
      held = true
      return new Promise(() => {})
    }
    return origGetDir(name, options)
  }
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: "hung-open-ws" },
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())
  await until(() => held, "OPFS open to stall")
  expect(runtime.filesystem.state.status).toBe("opening")
  expect(await settlesWithin(runtime.dispose())).toBe(true)
  expect(runtime.disposed).toBe(true)
  expect(locks.held("waffle-diskfs-lock-hung-open-ws")).toBe(false)
  storage.opfs.getDirectoryHandle = origGetDir
  // A replacement runtime on the same workspace opens cleanly.
  const replacement = createRuntime({
    filesystem: { storage: "opfs", name: "hung-open-ws" },
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => replacement.dispose())
  await replacement.filesystem.ready()
  await replacement.filesystem.writeFile("/ok.txt", "restarted")
  expect(await replacement.filesystem.readText("/ok.txt")).toBe("restarted")
})

test("page-side readFile enforces file read and directory search modes", async () => {
  const { fs } = inRealm()
  await fs.ready()
  await fs.writeFile("/modes/read-denied", "secret")
  await fs.writeFile("/modes/read-only", "visible")
  await fs.writeFile("/modes/no-search/child", "hidden")
  const root = await fs.root("/")
  await root.chmod("modes/read-denied", 0o200)
  await root.chmod("modes/read-only", 0o400)
  await root.chmod("modes/no-search", 0o600)
  expect(await rejection(fs.readFile("/modes/read-denied"))).toMatchObject({ errno: Errno.EACCES })
  expect(await rejection(fs.readFile("/modes/no-search/child"))).toMatchObject({
    errno: Errno.EACCES,
  })
  expect(await fs.readText("/modes/read-only")).toBe("visible")
  await root.chmod("modes/read-denied", 0o600)
  expect(await fs.readText("/modes/read-denied")).toBe("secret")
  await root.close()
})

test("reloadGraceMs does not misreport a post-lock OPFS failure as EBUSY", async () => {
  const storage = withBrowserStorage()
  storage.hooks.onOpenSyncAccessHandle = (path) => {
    if (path === "waffle-disks/post-lock-fail-ws/meta") {
      throw new DOMException("disk read boom", "UnknownError")
    }
  }
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: "post-lock-fail-ws" },
    workspaceOwnership: { onBusy: "error", reloadGraceMs: 15 },
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())
  const err = await rejection(runtime.filesystem.ready())
  expect(String(err)).toContain("disk read boom")
  expect(err).not.toMatchObject({ code: "WORKSPACE_BUSY" })
})

test("OPFS disposal cancels hung open lookup, hung bootstrap, and cancelled handshakes without leaking handles", async () => {
  const probeStorage = withBrowserStorage()
  const hungDir = new Promise<never>(() => {})
  let probeEntered = false
  probeStorage.setGetDirectory(() => {
    if (!probeStorage.locks.held("waffle-diskfs-lock-opfs-probe-hang")) {
      return Promise.resolve(probeStorage.opfs)
    }
    probeEntered = true
    return hungDir
  })
  cleanup.push(useKernelWorkerLocation())
  const Kernel = kernelWorkerClass()
  // A named root outside the catalog reaches the locked OPFS lookup under its workspace lock.
  const probeStalled = createRuntime({
    filesystem: { storage: "opfs", name: "opfs-probe-hang" },
    workers: { opfsIo: testOpfsWorker, fs: () => new Kernel() as unknown as Worker },
  })
  cleanup.push(() => probeStalled.dispose())
  await until(() => probeEntered, "the locked OPFS lookup to call getDirectory()")
  expect(probeStorage.locks.held("waffle-diskfs-lock-opfs-probe-hang")).toBe(true)
  expect(await settlesWithin(probeStalled.dispose())).toBe(true)
  expect(probeStorage.locks.held("waffle-diskfs-lock-opfs-probe-hang")).toBe(false)

  // Restore clean storage probe, then cancel two hung OPFS handshakes and confirm a third open succeeds.
  probeStorage.setGetDirectory(undefined)
  const { OpfsExtentDisk } = await import("../vfs/diskfs/opfs-disk.js")
  for (let i = 0; i < 3; i++) {
    const ch = new MessageChannel()
    const ac = new AbortController()
    const pending = OpfsExtentDisk.open({
      port: ch.port1,
      dirName: `opfs-cancel-${i}`,
      maxHandles: 2,
      handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
      incarnation: 1,
      signal: ac.signal,
    })
    await Bun.sleep(5)
    ac.abort(new VfsErrnoError(Errno.ECANCELED, "cancelled"))
    expect(await rejection(pending)).toMatchObject({ errno: Errno.ECANCELED })
    ch.port1.close()
    ch.port2.close()
  }
  // A 4th handshake answers immediately and must not fail EMFILE (32-handle runtime budget).
  const okChannel = new MessageChannel()
  okChannel.port2.onmessage = (event: MessageEvent) => {
    const req = event.data as { id: number; kind: string }
    okChannel.port2.postMessage({ id: req.id, ok: true })
  }
  const disk = await OpfsExtentDisk.open({
    port: okChannel.port1,
    dirName: "opfs-healthy-after-cancels",
    maxHandles: 2,
    handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
    incarnation: 1,
  })
  await disk.close()
  okChannel.port1.close()
  okChannel.port2.close()

  // Hung OPFS bootstrap I/O after the handshake must settle on disposal without queueing close.
  const { locks } = withBrowserStorage()
  const read = Promise.withResolvers<void>()
  class StalledWorker extends TestOpfsWorker {
    override postMessage(message: Parameters<TestOpfsWorker["postMessage"]>[0]): void {
      super.postMessage(message)
      message.port.onmessage = ({ data }: MessageEvent<{ kind: string; id: number }>) => {
        if (data.kind === "open") message.port.postMessage({ id: data.id, ok: true })
        else read.resolve()
      }
    }
  }
  const stalled = new SharedFilesystem({
    storage: "opfs",
    name: "opfs-boot-io-hang",
    worker: () => new Kernel() as unknown as Worker,
    opfsIo: () => new StalledWorker().asWorker(),
  })
  cleanup.push(() => stalled.dispose())
  await read.promise
  expect(locks.held("waffle-diskfs-lock-opfs-boot-io-hang")).toBe(true)
  expect(await settlesWithin(stalled.dispose())).toBe(true)
  expect(locks.held("waffle-diskfs-lock-opfs-boot-io-hang")).toBe(false)
  // Confirm handle budget was released by opening a healthy OPFS disk afterwards.
  const verifyChannel = new MessageChannel()
  verifyChannel.port2.onmessage = (event: MessageEvent) => {
    const req = event.data as { id: number }
    verifyChannel.port2.postMessage({ id: req.id, ok: true })
  }
  const healthyAfterBootCancel = await OpfsExtentDisk.open({
    port: verifyChannel.port1,
    dirName: "opfs-after-boot-io-cancel",
    maxHandles: 2,
    handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
    incarnation: 1,
  })
  await healthyAfterBootCancel.close()
  verifyChannel.port1.close()
  verifyChannel.port2.close()
})

test("a lane admission still in flight settles when the page stops the kernel itself", async () => {
  const { fs, fake } = await ledgerRealm()
  // The kernel took the lane, but this page stops it before the reply: no reply can come now.
  dropReplies(fake, "attachAuthorityLane")
  const lane = fs.openSpawnLane(() => {})
  await until(() => laneCount(fake) === 1, "the kernel's admission of the owner's lane")
  const { admission } = authorityLane(fs)
  // Disposal that stops waiting on the kernel (#911) stops it directly, without its dispose reply.
  ;(Reflect.get(fs, "stopKernel") as () => void).call(fs)
  expect(await settlesWithin(admission)).toBe(true)
  expect(await settlesWithin(fs.fenceSpawnLane(lane.laneId))).toBe(true)
  fs.releaseSpawnLane(lane.laneId)
  expect(authorityLaneCount(fs)).toBe(0)
})

/** An owner Worker whose terminate returns at once, while its exit is proven only by `exit()`. */
function slowExitOwnerWorker() {
  const worker = new InProcessOwnerWorker()
  let onclose: ((event: Pick<Event, "isTrusted">) => void) | undefined
  worker.addEventListener = (type: string, listener: (event: Pick<Event, "isTrusted">) => void) => {
    if (type === "close") onclose = listener
  }
  const terminate = worker.terminate.bind(worker)
  let stopRequested = false
  worker.terminate = () => {
    stopRequested = true
  }
  const exit = () => {
    expect(stopRequested).toBe(true)
    worker.terminate = terminate
    terminate()
    onclose?.({ isTrusted: true })
  }
  return { worker, exit }
}

test("a returned owner terminate releases no authority lane until the owner's exit is proven", async () => {
  const { fs, fake, charges } = await ledgerRealm()
  const { worker, exit } = slowExitOwnerWorker()
  const owner = new ProcessOwnerHost({
    bootEpochNs: bootEpochNs(),
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    kernel: {
      open: (stopped) => fs.openSpawnLane(stopped),
      fence: (laneId) => fs.fenceSpawnLane(laneId),
      release: (laneId) => fs.releaseSpawnLane(laneId),
    },
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {},
  })
  cleanup.push(() => owner.dispose())
  const identity = startOwner(fs, owner)
  const before = charges() - 1
  expect(await authorityLane(fs).admission).toBe("admitted")
  owner.dispose()
  // The kernel's half is done once it acknowledged the fence and forgot the lane.
  await until(() => laneCount(fake) === 0, "the kernel's fence")
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  // Chromium can keep running an owner turn after terminate returns: the lane stays charged.
  expect(owner.stopFailure).toBeUndefined()
  expect(authorityLaneCount(fs)).toBe(1)
  expect(charges()).toBe(before + 1)
  exit()
  await until(() => authorityLaneCount(fs) === 0, "the lane's retirement")
  expect(charges()).toBe(before)
  expect(identity.laneId).toBeGreaterThan(0)
})

test("the kernel's half of an authority lane waits for its exit proof, not its terminate", async () => {
  const events: string[] = []
  const { fs } = stopRecordingRealm(events)
  await fs.ready()
  const lane = fs.openSpawnLane(() => events.push("owner told"))
  expect(await authorityLane(fs).admission).toBe("admitted")
  fs.releaseSpawnLane(lane.laneId)
  // The kernel's terminate returns, but its exit proof is still due.
  const host = Reflect.get(fs, "host") as { stopOwnedWorker(): void | Promise<void> }
  const stop = host.stopOwnedWorker.bind(host)
  const proof = Promise.withResolvers<void>()
  host.stopOwnedWorker = () => {
    // The real stop runs now; the test decides the exit proof through `proof`.
    void stop()
    return proof.promise
  }
  let retired = false
  void fs.retire().then(() => (retired = true))
  await until(() => events.includes("kernel stopped"), "the kernel's terminate")
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  expect(events).toEqual(["kernel stopped"])
  expect(authorityLaneCount(fs)).toBe(1)
  expect(fs.stopped).toBe(false)
  expect(retired).toBe(false)
  proof.resolve()
  await until(() => retired, "the filesystem's retirement")
  expect(events).toEqual(["kernel stopped", "owner told"])
  expect(authorityLaneCount(fs)).toBe(0)
  expect(fs.stopped).toBe(true)
})

test("a kernel stop the page asked for keeps the kernel's lifetime watch for its exit proof", async () => {
  // Bun has no Web Locks: hand the owned kernel's client a lock manager to arm its watch on.
  const locks = new FakeLocks()
  const worker = { postMessage() {}, terminate() {} } as unknown as Worker
  const { client, ready } = VfsWorkerHostClient.createForOwner(
    { mounts: [], bootEpochNs: bootEpochNs() },
    worker,
    locks as unknown as LockManager,
  )
  void ready.catch(() => {})
  cleanup.push(() => client.stopExitWatch())
  await until(() => locks.entries(PAGE_CLIENT) > 0, "the lifetime anchors")
  // FakeLocks releases a hold in a promise continuation: count from its snapshot after a task
  // turn, once it has processed any release.
  const held = async () => {
    await Bun.sleep(0)
    const snapshot = await locks.query()
    return snapshot.held?.filter((lock) => lock.clientId === PAGE_CLIENT).length ?? 0
  }
  const anchors = await held()
  expect(anchors).toBeGreaterThan(0)
  const watch = Reflect.get(client, "lifetimeWatch") as object | undefined
  expect(watch).toBeDefined()
  client.stopped(new Error("stopped"))
  expect(await held()).toBe(anchors)
  expect(Reflect.get(client, "lifetimeWatch")).toBe(watch)
})

for (const handOut of ["before", "after"] as const)
  test(`an authority lane handed out ${handOut} it opens keeps its charge after both sides let go`, async () => {
    const { fs, charges } = await ledgerRealm()
    // An embedder's kernel or owner Worker received the lane: only its receipt proves it gone.
    if (handOut === "before") fs.handOutLanes()
    const before = charges()
    const lane = fs.openSpawnLane(() => {})
    if (handOut === "after") fs.handOutLanes()
    expect(await authorityLane(fs).admission).toBe("admitted")
    await fs.fenceSpawnLane(lane.laneId)
    fs.releaseSpawnLane(lane.laneId)
    expect(authorityLaneCount(fs)).toBe(0)
    expect(charges()).toBe(before + 1)
  })

test("an authority lane posted to an embedder kernel Worker keeps its charge after both sides let go", async () => {
  const { fs, charges } = await ledgerRealm(true)
  const before = charges()
  const lane = fs.openSpawnLane(() => {})
  expect(await authorityLane(fs).admission).toBe("admitted")
  await fs.fenceSpawnLane(lane.laneId)
  fs.releaseSpawnLane(lane.laneId)
  expect(authorityLaneCount(fs)).toBe(0)
  expect(charges()).toBe(before + 1)
})

for (const request of ["admission", "fence"] as const)
  test(`a terminated kernel whose exit is unproven is never sent an authority lane ${request}`, async () => {
    const { fs, fake } = inRealm()
    await fs.ready()
    const early = request === "fence" ? fs.openSpawnLane(() => {}) : undefined
    if (early) expect(await authorityLane(fs).admission).toBe("admitted")
    // The kernel's terminate returns, but its exit proof is still due.
    const host = Reflect.get(fs, "host") as { stopOwnedWorker(): void | Promise<void> }
    const stop = host.stopOwnedWorker.bind(host)
    const proof = Promise.withResolvers<void>()
    host.stopOwnedWorker = () => {
      // The real stop runs now; the test decides the exit proof through `proof`.
      void stop()
      return proof.promise
    }
    // A stop outside disposal, as a refused startup's: the facade is not sealed.
    let retired = false
    void (Reflect.get(fs, "stopWorkers") as () => Promise<void>)
      .call(fs)
      .then(() => (retired = true))
    expect(Reflect.get(fs, "kernelExit")).toBeDefined()
    const posted: string[] = []
    const post = fake.postMessage.bind(fake)
    fake.postMessage = (message: KernelWorkerRequest) => {
      posted.push(message.type)
      post(message)
    }
    const lane = early ?? fs.openSpawnLane(() => {})
    if (!early) expect(await authorityLane(fs).admission).toBe("refused")
    if (early) expect(await settlesWithin(fs.fenceSpawnLane(lane.laneId))).toBe(true)
    expect(posted).toEqual([])
    fs.releaseSpawnLane(lane.laneId)
    // A lane the kernel never received retires with its owner; one it holds waits for the proof.
    expect(authorityLaneCount(fs)).toBe(early ? 1 : 0)
    proof.resolve()
    await until(() => retired, "the filesystem's retirement")
    expect(authorityLaneCount(fs)).toBe(0)
  })

test("OPFS I/O Worker retirement waits for exit proof before posting retired", async () => {
  const { createPageOpfsIo } = await import("../vfs/diskfs/opfs-io-host.js")
  const listeners = new Map<string, Set<(event: Event) => void>>()
  let terminateCalls = 0
  let attachedPort: MessagePort | undefined
  const fakeWorker = {
    addEventListener(type: string, listener: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener)
    },
    postMessage(message: { readonly type?: string; readonly port?: MessagePort }) {
      if (message.type === "attach-port") attachedPort = message.port
    },
    terminate() {
      terminateCalls++
    },
  }
  const io = createPageOpfsIo(fakeWorker as unknown as Worker)
  let retired = false
  io.mount.opfsControl.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === "retired") retired = true
  }
  try {
    expect(attachedPort).toBeDefined()
    io.mount.opfsControl.postMessage("retire")
    await until(() => terminateCalls === 1, "OPFS I/O Worker terminate call")
    // Untrusted close event cannot prove exit.
    for (const listener of Array.from(listeners.get("close") ?? []))
      listener({ isTrusted: false } as Event)
    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
    expect(retired).toBe(false)
    // Repeated stop() returns a pending proof promise until trusted close arrives.
    const stopping = io.stop()
    expect(stopping).toBeInstanceOf(Promise)
    let stopResolved = false
    void Promise.resolve(stopping).then(() => (stopResolved = true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stopResolved).toBe(false)
    for (const listener of Array.from(listeners.get("close") ?? []))
      listener({ isTrusted: true } as Event)
    await until(() => retired && stopResolved, "OPFS retirement after trusted close")
    expect(retired).toBe(true)
    expect(stopResolved).toBe(true)
  } finally {
    attachedPort?.close()
    io.mount.opfsPort.close()
    io.mount.opfsControl.close()
  }
})

function fakeOpfsLifetimeWorker(onAttachPort?: () => void) {
  const listeners = new Map<string, Set<(event: Event) => void>>()
  const posted: string[] = []
  let holdArmExit: string | undefined
  let terminateCalls = 0
  const worker = {
    addEventListener(type: string, listener: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener)
    },
    postMessage(message: { readonly type?: string; readonly arm?: { readonly exit: string } }) {
      if (message.type) posted.push(message.type)
      if (message.type === "holdLifetime" && message.arm) holdArmExit = message.arm.exit
      if (message.type === "attach-port") onAttachPort?.()
    },
    terminate() {
      terminateCalls++
    },
  }
  const replyLifetime = (client: string) => {
    for (const listener of Array.from(listeners.get("message") ?? [])) {
      listener(
        new MessageEvent("message", {
          data: { type: "worker-lifetime", name: holdArmExit, client },
        }),
      )
    }
  }
  return {
    worker: worker as unknown as Worker,
    posted,
    holdArmExit: () => holdArmExit,
    terminateCalls: () => terminateCalls,
    replyLifetime,
  }
}

test("OPFS I/O Worker that loses lifetime proof before attach still posts retired without attaching the port", async () => {
  const { createPageOpfsIo } = await import("../vfs/diskfs/opfs-io-host.js")
  // LockManager that refuses every anchor request so LifetimeAnchors.awaitExit() reports loss synchronously.
  const refusingLocks: LockManager = {
    request: (_name: string, optionsOrCb: unknown, maybeCb?: unknown) => {
      const cb = (
        typeof optionsOrCb === "function" ? optionsOrCb : maybeCb
      ) as LockGrantedCallback<unknown>
      return Promise.resolve(cb(null))
    },
    query: async () => ({ held: [], pending: [] }),
  }
  const fake = fakeOpfsLifetimeWorker()
  const io = createPageOpfsIo(fake.worker, refusingLocks)
  const controlMessages: unknown[] = []
  io.mount.opfsControl.onmessage = (event: MessageEvent<unknown>) => {
    controlMessages.push(event.data)
  }
  try {
    expect(fake.posted).toEqual(["holdLifetime"])
    expect(fake.holdArmExit()).toBeDefined()
    // Let the refused anchor requests drop so live.size reaches 0 before the reply arrives.
    await Bun.sleep(0)
    fake.replyLifetime("worker-1")
    await until(
      () => controlMessages.includes("lost") && controlMessages.includes("retired"),
      "control peer receives lost and retired",
    )
    expect(fake.posted).toEqual(["holdLifetime"])
    expect(fake.terminateCalls()).toBe(1)
    expect(controlMessages).toEqual(["lost", "retired"])
    // Repeated stop() settles immediately since the I/O port was never attached.
    expect(io.stop()).toBeUndefined()
  } finally {
    io.mount.opfsPort.close()
    io.mount.opfsControl.close()
  }
})

test("OPFS I/O Worker whose attach-port transfer throws retires without stranding the kernel", async () => {
  const { createPageOpfsIo } = await import("../vfs/diskfs/opfs-io-host.js")
  const storage = installFakeBrowserStorage()
  cleanup.push(() => storage.restore())
  let attachAttempts = 0
  const fake = fakeOpfsLifetimeWorker(() => {
    attachAttempts++
    throw new DOMException("Port transfer failed", "DataCloneError")
  })
  const io = createPageOpfsIo(fake.worker, storage.locks as unknown as LockManager)
  const controlMessages: unknown[] = []
  io.mount.opfsControl.onmessage = (event: MessageEvent<unknown>) => {
    controlMessages.push(event.data)
  }
  try {
    expect(fake.holdArmExit()).toBeDefined()
    await Bun.sleep(0)
    fake.replyLifetime("worker-2")
    await until(
      () => controlMessages.includes("lost") && controlMessages.includes("retired"),
      "control peer receives lost and retired after attach-port throw",
    )
    expect(attachAttempts).toBe(1)
    expect(fake.terminateCalls()).toBe(1)
    expect(controlMessages).toEqual(["lost", "retired"])
    expect(io.stop()).toBeUndefined()
  } finally {
    io.mount.opfsPort.close()
    io.mount.opfsControl.close()
  }
})
