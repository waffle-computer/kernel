import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import {
  createRuntime,
  runtimeAvailability,
  RuntimeAvailabilityState,
  RuntimeStartupStage,
} from "../index.js"
import { replaceGlobal } from "./fixtures/display/mock-display.js"
import { DrivenPage } from "./fixtures/driven-page.js"
import {
  PageLifecycle,
  pageLifecycle,
  PageSignal,
  type StorageParkPolicy,
} from "../vfs/ownership/page-lifecycle.js"
import type { SharedFilesystemState } from "../browser/shared-fs-state.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  isDiskfsOpfsExtentName,
  OpfsIoKind,
} from "../vfs/diskfs/opfs-layout.js"
import { EXTENT_SIZE } from "../vfs/diskfs/format.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import type { OpfsIoWorkerEngine } from "../vfs/diskfs/opfs-io-worker.js"
import { OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { lockEligibleDisk } from "../vfs/worker/disk-open.js"
import { checkDisks } from "../vfs/worker/mounted-disks.js"
import { KernelRequestType, type KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { Errno } from "../vfs/errno.js"
import { catalogMountHarness, diskMount, rejection } from "./fixtures/catalog-mount-harness.js"
import { holdFile } from "./fixtures/cleared-origin.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, releases, withBrowserStorage, memoryRuntime } = catalogMountHarness(afterEach)
const dec = new TextDecoder()
const enc = new TextEncoder()
const DISK_LOCK_PREFIX = workspaceLockName("")
/** Short enough that an attempt held up by a request opens its gates again at once. */
const SHORT_PARK_BUDGET_MS = 50
type OpfsIoKind = (typeof OpfsIoKind)[keyof typeof OpfsIoKind]
/** Requests that change a volume: one of them must reach the disk before a write is synced. */
const WRITES: readonly OpfsIoKind[] = [
  OpfsIoKind.PROVISION,
  OpfsIoKind.WRITE_RUNS,
  OpfsIoKind.PUBLISH_ROOT,
]

/** Requests that read file data from a volume. */
const READS: readonly OpfsIoKind[] = [OpfsIoKind.READ, OpfsIoKind.READ_BATCH, OpfsIoKind.READ_AHEAD]

/** An OPFS I/O Worker that keeps every engine it attaches, and can hold one request kind. */
class HeldOpfsWorker extends TestOpfsWorker {
  readonly engines: OpfsIoWorkerEngine[] = []
  /** Report an error while the Worker is being stopped, so its volume is closed by then. */
  errorOnStop = false
  /** `terminate()` throws, and the Worker runs on. */
  refuseStop = false

  override terminate(): void {
    if (this.refuseStop) {
      this.stopping.resolve()
      throw new Error("terminate refused")
    }
    const failing = this.errorOnStop
    this.errorOnStop = false
    if (failing) this.dispatchEvent(new Event("error"))
    super.terminate()
  }

  override postMessage(message: Parameters<TestOpfsWorker["postMessage"]>[0]): void {
    super.postMessage(message)
    if (this.engine && !this.engines.includes(this.engine)) this.engines.push(this.engine)
  }

  /**
   * Hold the next request of one of `kinds` on `engine` until `release` runs; `entered` settles
   * when it arrives. A held request is in flight, so a park cannot close its gate meanwhile.
   */
  hold(kinds: readonly OpfsIoKind[], engine = this.engines[0]!) {
    const entered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    releases.push(released.resolve)
    const handle = engine.handle.bind(engine)
    let armed = true
    engine.handle = async (request) => {
      if (armed && kinds.includes(request.kind)) {
        armed = false
        entered.resolve()
        await released.promise
      }
      return handle(request)
    }
    return { entered: entered.promise, release: released.resolve }
  }
}

interface ParkedPage {
  readonly fs: SharedFilesystem
  readonly page: DrivenPage
  readonly io: HeldOpfsWorker[]
  readonly losses: OwnerLoss[]
}

const defaultKernel = kernelWorkerClass()

/** A kernel whose diskfs mounts name volumes outside the workspace catalog. */
function uncataloguedKernel(host: { readonly parkBudgetMs?: number } = {}) {
  return kernelWorkerClass({
    host: {
      ...host,
      lockDisk: (workspace, spec, config, signal) =>
        lockEligibleDisk(workspace, { ...spec, backend: "opfs", catalog: false }, config, signal),
    },
  })
}

/** Let every queued task and microtask run. */
const settle = () => new Promise((settled) => setTimeout(settled, 0))

function open(
  storage: FakeBrowserStorage,
  name: string,
  {
    policy = "hidden",
    Kernel = defaultKernel,
    onBusy = "error",
    page = new DrivenPage(),
    lifecycle = new PageLifecycle(page),
  }: {
    policy?: StorageParkPolicy
    Kernel?: ReturnType<typeof kernelWorkerClass>
    onBusy?: "error" | "wait"
    page?: DrivenPage
    lifecycle?: Pick<PageLifecycle, "watch">
  } = {},
): ParkedPage {
  void storage
  const io: HeldOpfsWorker[] = []
  const fs = new SharedFilesystem(
    {
      worker: () => new Kernel() as unknown as Worker,
      opfsIo: () => {
        const worker = new HeldOpfsWorker()
        io.push(worker)
        return worker.asWorker()
      },
      storage: "opfs",
      name,
      workspaceOwnership: { onBusy, park: policy },
    },
    undefined,
    undefined,
    false,
    lifecycle,
  )
  const losses: OwnerLoss[] = []
  fs.onOwnershipLost = (loss) => losses.push(loss)
  cleanup.push(() => fs.dispose())
  return { fs, page, io, losses }
}

function stateWhere(
  fs: SharedFilesystem,
  matches: (state: SharedFilesystemState) => boolean,
): Promise<SharedFilesystemState> {
  if (matches(fs.state)) return Promise.resolve(fs.state)
  const seen = Promise.withResolvers<SharedFilesystemState>()
  const previous = fs.onStateChange
  fs.onStateChange = (state) => {
    void previous?.(state)
    if (matches(state)) seen.resolve(state)
  }
  return seen.promise
}

const parked = (fs: SharedFilesystem) => stateWhere(fs, (state) => state.parked === true)
const unparked = (fs: SharedFilesystem) => stateWhere(fs, (state) => state.parked === false)
const failed = (fs: SharedFilesystem) => stateWhere(fs, (state) => state.status === "failed")

function diskLocksHeld(storage: FakeBrowserStorage): string[] {
  const names = new Set(storage.locks.requested.filter((name) => name.startsWith(DISK_LOCK_PREFIX)))
  return Array.from(names).filter((name) => storage.locks.held(name))
}

function liveSyncHandles(storage: FakeBrowserStorage): () => number {
  let live = 0
  storage.hooks.onSyncHandleOpened = () => (live += 1)
  storage.hooks.close = () => (live -= 1)
  return () => live
}

async function text(fs: SharedFilesystem, path: string): Promise<string> {
  return dec.decode(await fs.readFile(path))
}

async function volumeDirectories(storage: FakeBrowserStorage): Promise<string[]> {
  const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)
  const names: string[] = []
  if (!disks) return names
  for await (const { name, kind } of disks.values()) if (kind === "directory") names.push(name)
  return names
}

test("a park lets go of the lock and every handle; a reattach resumes processes' files in place", async () => {
  const storage = withBrowserStorage()
  const live = liveSyncHandles(storage)
  const { fs, page, losses } = open(storage, "park-round-trip")
  await fs.ready()
  await fs.writeFile("/keep.txt", "one")
  const root = await fs.root("/")
  cleanup.push(() => root.close())
  const file = await root.open("keep.txt", { access: "readwrite" })
  const pinned = await root.openRevision("keep.txt")
  await fs.writeFile("/keep.txt", "two")
  expect(diskLocksHeld(storage)).toHaveLength(1)

  page.emit(PageSignal.Hidden)
  expect(await parked(fs)).toMatchObject({ status: "ready", parked: true })
  expect(diskLocksHeld(storage)).toEqual([])
  expect(live()).toBe(0)

  const late = fs.writeFile("/late.txt", "three")
  page.emit(PageSignal.Visible)
  expect(await unparked(fs)).toMatchObject({ status: "ready", parked: false })
  await late
  expect(diskLocksHeld(storage)).toHaveLength(1)
  expect(await text(fs, "/late.txt")).toBe("three")
  const bytes = new Uint8Array(8)
  expect(dec.decode(bytes.subarray(0, await pinned.read(bytes, 0n)))).toBe("one")
  expect(dec.decode(bytes.subarray(0, await file.read(bytes, { offset: 0n })))).toBe("two")
  await pinned.close()
  await file.close()
  expect(losses).toEqual([])
  expect(fs.ownershipLost).toBe(false)
})

test("another owner that writes the parked workspace supersedes this one", async () => {
  const storage = withBrowserStorage()
  const first = open(storage, "park-superseded")
  await first.fs.ready()
  await first.fs.writeFile("/mine.txt", "first")
  first.page.emit(PageSignal.Hidden)
  await parked(first.fs)
  // A sync must reach storage, so it waits at the parked gate.
  const blocked = rejection(first.fs.writeFile("/blocked.txt", "never").then(() => first.fs.sync()))

  const second = open(storage, "park-superseded", { policy: "never" })
  await second.fs.ready()
  await second.fs.writeFile("/theirs.txt", "second")
  await second.fs.sync()
  await second.fs.dispose()

  first.page.emit(PageSignal.Visible)
  expect(await failed(first.fs)).toMatchObject({ status: "failed" })
  expect(first.losses).toEqual([
    { reason: OwnerLossReason.Superseded, message: expect.any(String) },
  ])
  expect(await blocked).toMatchObject({ message: expect.stringContaining("another owner") })
  // The lost runtime's teardown closes the volume it opened to compare, and lets the lock go.
  await first.fs.dispose()
  expect(diskLocksHeld(storage)).toEqual([])
  const third = open(storage, "park-superseded", { policy: "never" })
  await third.fs.ready()
  expect(await text(third.fs, "/theirs.txt")).toBe("second")
  expect(await text(third.fs, "/mine.txt")).toBe("first")
})

test("an owner holding the lock at reattach supersedes the parked one", async () => {
  const storage = withBrowserStorage()
  const first = open(storage, "park-lock-held")
  await first.fs.ready()
  first.page.emit(PageSignal.Hidden)
  await parked(first.fs)
  const second = open(storage, "park-lock-held", { policy: "never" })
  await second.fs.ready()

  first.page.emit(PageSignal.Visible)
  await failed(first.fs)
  expect(first.losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.Superseded])
  await second.fs.writeFile("/still-mine.txt", "second")
  expect(await text(second.fs, "/still-mine.txt")).toBe("second")
})

test("a storage check changes nothing, fails while parked, and finds storage that is gone", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-check")
  await fs.ready()
  await fs.writeFileDurable("/kept.txt", new TextEncoder().encode("kept"))
  let writes = 0
  storage.hooks.write = () => void (writes += 1)
  await fs.host.checkStorage()
  expect(writes).toBe(0)

  page.emit(PageSignal.Hidden)
  await parked(fs)
  expect(await rejection(fs.host.checkStorage())).toMatchObject({ errno: Errno.EIO })
  page.emit(PageSignal.Visible)
  await unparked(fs)
  await fs.host.checkStorage()
  expect(losses).toEqual([])

  storage.opfs.clearBucket()
  expect(await rejection(fs.host.checkStorage())).toBeInstanceOf(VfsOwnerLostError)
  await failed(fs)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(storage.opfs.originBroken).toBe(false)
})

test("a check or a park whose read of meta fails once carries on with the storage intact", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-unreadable")
  await fs.ready()
  await fs.writeFileDurable("/kept.txt", new TextEncoder().encode("kept"))
  let failures = 0
  const failOnce = () => {
    storage.hooks.onReadFile = (path) => {
      if (!path.endsWith("/meta")) return
      storage.hooks.onReadFile = undefined
      failures += 1
      throw new DOMException("The file could not be read", "NotReadableError")
    }
  }

  failOnce()
  expect(await rejection(fs.host.checkStorage())).toMatchObject({ errno: Errno.EIO })
  failOnce()
  page.emit(PageSignal.Hidden)
  await parked(fs)
  page.emit(PageSignal.Visible)
  await unparked(fs)
  expect(failures).toBe(2)
  expect(losses).toEqual([])
  expect(await text(fs, "/kept.txt")).toBe("kept")
})

test("a park that finds the storage cleared loses it", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-cleared")
  await fs.ready()
  await fs.writeFileDurable("/kept.txt", new TextEncoder().encode("kept"))
  storage.opfs.clearBucket()
  page.emit(PageSignal.Hidden)
  await failed(fs)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(storage.opfs.originBroken).toBe(false)
})

test("a page whose site was cleared while it was parked never waits for the new files", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-replaced")
  await fs.ready()
  page.emit(PageSignal.Hidden)
  await parked(fs)
  const [dir] = await volumeDirectories(storage)
  storage.opfs.clearBucket()
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  await holdFile(cleanup, await disks.getDirectoryHandle(dir!, { create: true }), DISKFS_OPFS_META)
  storage.openedSyncHandles.length = 0

  page.emit(PageSignal.Visible)
  await failed(fs)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(storage.openedSyncHandles).toEqual([])
})

test("a parked page comes back after its root handle turned invalid with nothing cleared", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-restarted")
  await fs.ready()
  await fs.writeFile("/kept.txt", "kept")
  page.emit(PageSignal.Hidden)
  await parked(fs)
  storage.opfs.restartProcess()

  page.emit(PageSignal.Visible)
  expect(await unparked(fs)).toMatchObject({ status: "ready", parked: false })
  expect(await text(fs, "/kept.txt")).toBe("kept")
  expect(losses).toEqual([])
})

test("a removed workspace directory is storage-lost and nothing is created again", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-storage-lost")
  await fs.ready()
  await fs.writeFile("/a.txt", "a")
  page.emit(PageSignal.Hidden)
  await parked(fs)
  const [volume] = await volumeDirectories(storage)
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT)
  await disks.removeEntry(volume!, { recursive: true })

  page.emit(PageSignal.Visible)
  await failed(fs)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(await volumeDirectories(storage)).not.toContain(volume)
})

test("visible before DETACH cancels the park with nothing lost", async () => {
  const storage = withBrowserStorage()
  const { fs, page, io } = open(storage, "park-cancelled")
  await fs.ready()
  await fs.writeFile("/before.txt", "kept")
  const held = io[0]!.hold(WRITES)
  const write = fs.writeFile("/held.txt", "held").then(() => fs.sync())
  await held.entered
  const states: SharedFilesystemState[] = []
  fs.onStateChange = (state) => void states.push(state)

  page.emit(PageSignal.Hidden)
  page.emit(PageSignal.Visible)
  held.release()
  await write
  await fs.writeFile("/after.txt", "written")
  await fs.sync()
  expect(await text(fs, "/held.txt")).toBe("held")
  expect(states.some((state) => state.parked === true)).toBe(false)
  expect(diskLocksHeld(storage)).toHaveLength(1)
  expect(await text(fs, "/before.txt")).toBe("kept")
  expect(await text(fs, "/after.txt")).toBe("written")
  expect(fs.ownershipLost).toBe(false)
})

/** More than a volume keeps in memory as it mounts. */
const COLD_TEXT = "cold".repeat(256 * 1024)

/** A filesystem whose `/cold.txt` is on disk only, so reading it sends the I/O Worker a request. */
async function openCold(storage: FakeBrowserStorage, name: string): Promise<ParkedPage> {
  const first = open(storage, name, { policy: "never" })
  await first.fs.ready()
  await first.fs.writeFile("/cold.txt", COLD_TEXT)
  await first.fs.dispose()
  const Kernel = kernelWorkerClass({ host: { parkBudgetMs: SHORT_PARK_BUDGET_MS } })
  const opened = open(storage, name, { Kernel })
  await opened.fs.ready()
  return opened
}

/** Wait until an attempt to park a busy volume has given up. */
const outlastBudget = () => new Promise((resolve) => setTimeout(resolve, 2 * SHORT_PARK_BUDGET_MS))

/** Count how often `fs` reports its storage parked. */
function countParks(fs: SharedFilesystem): () => number {
  let parks = 0
  let before = fs.state.parked
  fs.onStateChange = ({ parked: now }) => {
    if (now && !before) parks += 1
    before = now
  }
  return () => parks
}

test("a page that stays hidden parks once its volume is free", async () => {
  const storage = withBrowserStorage()
  const { fs, page, io } = await openCold(storage, "park-budget")
  const parks = countParks(fs)
  const held = io[0]!.hold(READS)
  const read = text(fs, "/cold.txt")
  await held.entered

  // The read in flight keeps the gate from closing for longer than the budget.
  page.emit(PageSignal.Hidden)
  await outlastBudget()
  const write = fs.writeFile("/meanwhile.txt", "written")
  expect(parks()).toBe(0)
  expect(diskLocksHeld(storage)).toHaveLength(1)

  held.release()
  expect(await read).toBe(COLD_TEXT)
  await write
  await parked(fs)
  expect(diskLocksHeld(storage)).toEqual([])
  page.emit(PageSignal.Visible)
  await unparked(fs)
  expect(parks()).toBe(1)
  expect(await text(fs, "/meanwhile.txt")).toBe("written")
})

test("disposal ends a park that is still trying", async () => {
  const storage = withBrowserStorage()
  const { fs, page, io } = await openCold(storage, "park-busy-dispose")
  const parks = countParks(fs)
  const held = io[0]!.hold(READS)
  const read = text(fs, "/cold.txt").catch(() => {})
  await held.entered
  page.emit(PageSignal.Hidden)
  await outlastBudget()

  const disposed = fs.dispose()
  held.release()
  await disposed
  await read
  expect(parks()).toBe(0)
  expect(diskLocksHeld(storage)).toEqual([])
})

test("a lost I/O Worker ends a park that is still trying", async () => {
  const storage = withBrowserStorage()
  const { fs, io, losses } = await openCold(storage, "park-busy-lost")
  const parks = countParks(fs)
  const held = io[0]!.hold(READS)
  const read = text(fs, "/cold.txt").catch(() => {})
  await held.entered
  const parking = fs.host.parkStorage()
  await outlastBudget()

  io[0]!.exit()
  expect(await parking.catch(() => false)).toBe(false)
  await failed(fs)
  held.release()
  await read
  expect(parks()).toBe(0)
  expect(losses).toHaveLength(1)
})

test("disposal while a write waits at a parked gate ends the wait and stops the kernel", async () => {
  const storage = withBrowserStorage()
  const { fs, page } = open(storage, "park-dispose")
  await fs.ready()
  await fs.writeFile("/a.txt", "a")
  page.emit(PageSignal.Hidden)
  await parked(fs)
  await fs.writeFile("/blocked.txt", "never")
  const blocked = rejection(fs.sync())
  await settle()
  await fs.dispose()
  expect(fs.stopped).toBe(true)
  expect(await blocked).toMatchObject({ errno: Errno.ECANCELED })
  expect(diskLocksHeld(storage)).toEqual([])

  // The workspace opens again, with what the park committed.
  const again = open(storage, "park-dispose", { policy: "never" })
  await again.fs.ready()
  expect(await text(again.fs, "/a.txt")).toBe("a")
})

test("disposing a parked runtime leaves an open orphan's reclaim to the next boot", async () => {
  const storage = withBrowserStorage()
  const { fs, page } = open(storage, "park-dispose-orphan")
  await fs.ready()
  await fs.writeFile("/kept.txt", "kept")
  const root = await fs.root("/")
  const orphan = await root.open("orphan.txt", { access: "readwrite", create: true })
  await orphan.write(enc.encode("orphan"))
  expect(await fs.remove("/orphan.txt")).toBe(true)
  expect(await fs.readFile("/orphan.txt")).toBeUndefined()
  page.emit(PageSignal.Hidden)
  await parked(fs)

  await fs.dispose()
  expect(diskLocksHeld(storage)).toEqual([])
  const again = open(storage, "park-dispose-orphan", { policy: "never" })
  await again.fs.ready()
  expect(await text(again.fs, "/kept.txt")).toBe("kept")
  expect(await again.fs.readFile("/orphan.txt")).toBeUndefined()
})

test("disposing a parked runtime drops writes it applied in memory while parked", async () => {
  const storage = withBrowserStorage()
  const { fs, page } = open(storage, "park-dispose-cached")
  await fs.ready()
  await fs.writeFile("/a.txt", "committed")
  const root = await fs.root("/")
  const file = await root.open("a.txt", { access: "readwrite" })
  expect(dec.decode(await fs.readFile("/a.txt"))).toBe("committed")
  page.emit(PageSignal.Hidden)
  await parked(fs)
  const written = file.write(enc.encode("in memory"), { offset: 0n }).then(
    () => "applied",
    () => "refused",
  )

  await fs.dispose()
  expect(await written).toMatch(/^(applied|refused)$/)
  expect(diskLocksHeld(storage)).toEqual([])
  const again = open(storage, "park-dispose-cached", { policy: "never" })
  await again.fs.ready()
  expect(await text(again.fs, "/a.txt")).toBe("committed")
})

/** A parked runtime whose detached volume took a write the park did not commit. */
async function parkedWithDetachedWrite(
  storage: FakeBrowserStorage,
  name: string,
  Kernel = defaultKernel,
) {
  const { id } = await createBrowserWorkspacesApi().create({ name })
  const opened = open(storage, `${name}-root`, { Kernel })
  const { fs, page } = opened
  await fs.ready()
  const mount = await fs.mounts.mount(diskMount(id))
  const root = await fs.root("/mnt")
  const file = await root.open("a.txt", { access: "readwrite", create: true })
  await file.write(enc.encode("committed"), { offset: 0n })
  await file.sync()
  await root.close()
  await fs.mounts.unmount(mount.id, { detach: true })
  page.emit(PageSignal.Hidden)
  await parked(fs)
  await file.write(enc.encode("in memory"), { offset: 0n })
  return { ...opened, id, file }
}

test("disposing a parked runtime drops a detached volume's write, whose close waits, without failing", async () => {
  const storage = withBrowserStorage()
  const { fs, file, id } = await parkedWithDetachedWrite(storage, "park-detached")
  // The last reference: the volume's final commit waits at the parked gate.
  const closing = rejection(file.close())
  await settle()
  await fs.dispose()
  // The closer still hears that its write was not saved.
  expect(await closing).toMatchObject({ errno: Errno.ECANCELED })
  expect(diskLocksHeld(storage)).toEqual([])
  const next = await createBrowserWorkspacesApi().open(id, { writable: false })
  cleanup.push(() => next.close())
  expect(dec.decode((await next.filesystem.readFile("a.txt")).bytes)).toBe("committed")
})

/** A kernel told that the I/O Worker of a volume mounted after startup cannot be proven stopped. */
class UnprovenStopKernel extends defaultKernel {
  override postMessage(message: KernelWorkerRequest): void {
    super.postMessage(withUnprovenStop(message))
  }
}

function withUnprovenStop(message: KernelWorkerRequest): KernelWorkerRequest {
  if (message.type !== KernelRequestType.ANSWER_PAGE_REQUEST || !message.answer.ok) return message
  const { answer } = message
  if (!answer.transfer) return message
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = (event) => {
    if (event.data === OpfsMessage.RETIRE) port1.postMessage(OpfsMessage.UNPROVEN)
  }
  cleanup.push(() => port1.close())
  return { ...message, answer: { ...answer, value: { ...answer.value, opfsControl: port2 } } }
}

test("disposing a parked runtime still reports a detached volume whose I/O Worker did not stop", async () => {
  const storage = withBrowserStorage()
  const { fs, file } = await parkedWithDetachedWrite(
    storage,
    "park-detached-stuck",
    UnprovenStopKernel,
  )
  const closing = rejection(file.close())
  await settle()
  expect(await rejection(fs.dispose())).toMatchObject({
    errno: Errno.EIO,
    message: expect.stringContaining("stop is unproven"),
  })
  expect(await closing).toMatchObject({ errno: Errno.ECANCELED })
})

test("an uncertain close at DETACH is a fault, and the lock outlives the I/O Worker", async () => {
  const storage = withBrowserStorage()
  const { fs, page, io, losses } = open(storage, "park-uncertain-detach")
  await fs.ready()
  await fs.writeFile("/a.txt", "a")
  const [lock] = diskLocksHeld(storage)
  const order: string[] = []
  const worker = io[0]!
  // The Worker exits only when the test says so: until then nobody may take the workspace.
  worker.delayExit = true
  const free = storage.locks.whenFree(lock!).then(() => void order.push("lock free"))
  storage.hooks.close = (name) => {
    if (name === DISKFS_OPFS_META) throw new DOMException("Close failed", "InvalidStateError")
  }

  page.emit(PageSignal.Hidden)
  await worker.stopping.promise
  await settle()
  order.push("I/O Worker exited")
  worker.exit()
  await free
  await failed(fs)
  expect(order).toEqual(["I/O Worker exited", "lock free"])
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.Fault])
})

test("a filesystem opened on a hidden page abandons its start and leaves the lifecycle", async () => {
  const storage = withBrowserStorage()
  const page = new DrivenPage(true)
  const lifecycle = new PageLifecycle(page)
  let watching = 0
  const counted: Pick<PageLifecycle, "watch"> = {
    watch: (participant) => {
      watching += 1
      const leave = lifecycle.watch(participant)
      return () => {
        watching -= 1
        leave()
      }
    },
  }
  const { fs } = open(storage, "park-born-hidden", { page, lifecycle: counted })
  const error = await rejection(fs.ready())
  expect((error as Error).message).toContain("hidden")
  await fs.dispose().catch(() => {})
  expect(watching).toBe(0)
  expect(diskLocksHeld(storage)).toEqual([])
})

/**
 * Leave a dirty write in memory on a parked page, hold the reattach's `OPEN` in flight and begin
 * disposal; the `OPEN` answers only after shutdown has ended the parked waits. Answers how a
 * diskfs mount waiting on the parked storage ended, which marks that moment.
 */
async function disposeDuringReattach({ fs, page, io }: ParkedPage, child: string) {
  await fs.writeFile("/parked.txt", "in memory")
  const waiting = rejection(fs.mounts.mount(diskMount(child)))
  const opening = io[0]!.hold([OpfsIoKind.OPEN])
  page.emit(PageSignal.Visible)
  await opening.entered
  const disposed = fs.dispose()
  const ended = await waiting
  opening.release()
  await disposed
  return ended
}

test("disposal during a reattach that would resume keeps the volume parked for its close", async () => {
  const storage = withBrowserStorage()
  const Kernel = uncataloguedKernel()
  const parkedPage = open(storage, "park-dispose-resume", { Kernel })
  await parkedPage.fs.ready()
  await parkedPage.fs.writeFile("/a.txt", "a")
  parkedPage.page.emit(PageSignal.Hidden)
  await parked(parkedPage.fs)

  const ended = await disposeDuringReattach(parkedPage, "park-dispose-resume-child")
  expect(ended).toMatchObject({ errno: Errno.ECANCELED })
  expect(parkedPage.losses).toEqual([])
  expect(diskLocksHeld(storage)).toEqual([])
  const again = open(storage, "park-dispose-resume", { policy: "never", Kernel })
  await again.fs.ready()
  expect(await text(again.fs, "/a.txt")).toBe("a")
  expect(await again.fs.readFile("/parked.txt")).toBeUndefined()
})

test("disposal during a reattach that finds another owner reports no loss", async () => {
  const storage = withBrowserStorage()
  const Kernel = uncataloguedKernel()
  const parkedPage = open(storage, "park-dispose-superseded", { Kernel })
  await parkedPage.fs.ready()
  parkedPage.page.emit(PageSignal.Hidden)
  await parked(parkedPage.fs)
  const second = open(storage, "park-dispose-superseded", { policy: "never", Kernel })
  await second.fs.ready()
  await second.fs.writeFile("/theirs.txt", "second")
  await second.fs.sync()
  await second.fs.dispose()

  const ended = await disposeDuringReattach(parkedPage, "park-dispose-superseded-child")
  expect(ended).toMatchObject({ errno: Errno.ECANCELED })
  expect(parkedPage.losses).toEqual([])
  expect(parkedPage.fs.ownershipLost).toBe(false)
  expect(diskLocksHeld(storage)).toEqual([])
})

test("disposal during a reattach that finds storage gone reports no loss", async () => {
  const storage = withBrowserStorage()
  const Kernel = uncataloguedKernel()
  const parkedPage = open(storage, "park-dispose-storage-lost", { Kernel })
  await parkedPage.fs.ready()
  parkedPage.page.emit(PageSignal.Hidden)
  await parked(parkedPage.fs)
  const [volume] = await volumeDirectories(storage)
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT)
  await disks.removeEntry(volume!, { recursive: true })

  const ended = await disposeDuringReattach(parkedPage, "park-dispose-storage-lost-child")
  expect(ended).toMatchObject({ errno: Errno.ECANCELED })
  expect(parkedPage.losses).toEqual([])
  expect(parkedPage.fs.ownershipLost).toBe(false)
  expect(diskLocksHeld(storage)).toEqual([])
})

test("disposal that aborts a contended reattach still closes the volume cleanly", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-dispose-contended")
  await fs.ready()
  await fs.writeFile("/a.txt", "a")
  page.emit(PageSignal.Hidden)
  await parked(fs)
  const [volume] = await volumeDirectories(storage)
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT)
  const meta = await (await disks.getDirectoryHandle(volume!)).getFileHandle(DISKFS_OPFS_META)
  // Another handle still holds `meta`, so the reattach's `OPEN` waits for it.
  const stray = await meta.createSyncAccessHandle()
  cleanup.push(() => stray.close())
  const contended = Promise.withResolvers<void>()
  storage.hooks.onOpenSyncAccessHandle = (path) => {
    if (path.endsWith(`/${DISKFS_OPFS_META}`)) contended.resolve()
  }
  page.emit(PageSignal.Visible)
  await contended.promise
  // The reattach took the lock back before it touched storage.
  expect(diskLocksHeld(storage)).toHaveLength(1)

  await fs.dispose()
  expect(losses).toEqual([])
  expect(diskLocksHeld(storage)).toEqual([])
})

test("every mounted volume parks, or none does", async () => {
  const storage = withBrowserStorage()
  const Kernel = uncataloguedKernel({ parkBudgetMs: SHORT_PARK_BUDGET_MS })
  const { fs, page, io } = open(storage, "park-multi", { Kernel })
  await fs.ready()
  await fs.mounts.mount(diskMount("park-multi-child"))
  await fs.writeFile("/root.txt", "root")
  await fs.writeFile("/mnt/child.txt", "child")
  expect(diskLocksHeld(storage)).toHaveLength(2)

  const child = io.at(-1)!
  const held = child.hold(WRITES, child.engines.at(-1))
  const write = fs.writeFile("/mnt/held.txt", "held").then(() => fs.sync())
  await held.entered
  page.emit(PageSignal.Hidden)
  await outlastBudget()
  expect(fs.state.parked).not.toBe(true)
  expect(diskLocksHeld(storage)).toHaveLength(2)
  expect(await text(fs, "/root.txt")).toBe("root")

  held.release()
  await write
  await parked(fs)
  expect(diskLocksHeld(storage)).toEqual([])
  const late = fs.writeFile("/mnt/late.txt", "late")
  page.emit(PageSignal.Visible)
  await unparked(fs)
  await late
  expect(diskLocksHeld(storage)).toHaveLength(2)
  expect(await text(fs, "/mnt/late.txt")).toBe("late")
  expect(await text(fs, "/mnt/child.txt")).toBe("child")
})

/** A runtime with a root and a workspace on `/mnt`, and the I/O Worker engine of each. */
async function openWithChild(storage: FakeBrowserStorage, name: string, parkBudgetMs?: number) {
  const Kernel = uncataloguedKernel(parkBudgetMs === undefined ? {} : { parkBudgetMs })
  const opened = open(storage, name, { Kernel })
  const { fs, io } = opened
  await fs.ready()
  await fs.writeFile("/root.txt", "root")
  const spec = diskMount(`${name}-child`)
  const { id } = await fs.mounts.mount(spec)
  await fs.writeFile("/mnt/child.txt", "child")
  await fs.sync()
  const child = io.at(-1)!
  const unmount = () => fs.mounts.unmount(id)
  const detach = () => fs.mounts.unmount(id, { detach: true })
  const holdChild = (kinds: readonly OpfsIoKind[]) => child.hold(kinds, child.engines.at(-1))
  return { ...opened, spec, child, unmount, detach, holdChild }
}

/** How the unmounted workspace's own close goes. */
const CHILD_CLOSES = [
  { errorOnStop: false, how: "" },
  { errorOnStop: true, how: " though its I/O Worker fails as it stops" },
]

/** The next disk whose gate closes, once it has. */
function nextClosedGate(): Promise<OpfsExtentDisk> {
  const closed = Promise.withResolvers<OpfsExtentDisk>()
  const closeGate = OpfsExtentDisk.prototype.closeGate
  const spy = spyOn(OpfsExtentDisk.prototype, "closeGate").mockImplementation(async function (
    this: OpfsExtentDisk,
    signal,
  ) {
    await closeGate.call(this, signal)
    closed.resolve(this)
  })
  cleanup.push(() => spy.mockRestore())
  return closed.promise
}

/** The runtime kept its root, and the unmounted child is free to mount again with its data. */
async function expectOnlyChildGone(
  storage: FakeBrowserStorage,
  { fs, losses, spec }: Awaited<ReturnType<typeof openWithChild>>,
): Promise<void> {
  expect(losses).toEqual([])
  expect(fs.ownershipLost).toBe(false)
  expect(diskLocksHeld(storage)).toHaveLength(1)
  expect(await text(fs, "/root.txt")).toBe("root")
  await fs.mounts.mount(spec)
  expect(await text(fs, "/mnt/child.txt")).toBe("child")
}

/** Run `close`, which ends the child, between its own gate's closing and the root's. */
async function closeBehindGate(
  { fs, page, io, child }: Awaited<ReturnType<typeof openWithChild>>,
  errorOnStop: boolean,
  close: () => Promise<unknown>,
): Promise<void> {
  child.errorOnStop = errorOnStop
  const held = io[0]!.hold(WRITES)
  const write = fs.writeFile("/root.txt", "root").then(() => fs.sync())
  await held.entered
  // The root's write in flight keeps its own gate open, so the first gate to close is the child's.
  const closed = nextClosedGate()
  page.emit(PageSignal.Hidden)
  const disk = await closed
  expect(disk.holding).toBe(true)
  await close()
  expect(disk.closing).toBe(true)
  held.release()
  await write
}

test.each(CHILD_CLOSES)(
  "a workspace unmounted behind its closed gate leaves the park to the others$how",
  async ({ errorOnStop }) => {
    const storage = withBrowserStorage()
    const opened = await openWithChild(storage, "park-unmount-gate", SUBPROCESS_TEST_MS)
    const { fs, page } = opened
    await closeBehindGate(opened, errorOnStop, opened.unmount)
    await parked(fs)
    expect(diskLocksHeld(storage)).toEqual([])
    page.emit(PageSignal.Visible)
    await unparked(fs)
    await expectOnlyChildGone(storage, opened)
  },
)

test.each(CHILD_CLOSES)(
  "a detached workspace whose last file closes behind its closed gate leaves the park to the others$how",
  async ({ errorOnStop }) => {
    const storage = withBrowserStorage()
    const opened = await openWithChild(storage, "park-detached-gate", SUBPROCESS_TEST_MS)
    const { fs, page } = opened
    const root = await fs.root("/mnt")
    const file = await root.open("child.txt", { access: "read" })
    await root.close()
    await opened.detach()
    await closeBehindGate(opened, errorOnStop, () => file.close())
    await parked(fs)
    expect(diskLocksHeld(storage)).toEqual([])
    page.emit(PageSignal.Visible)
    await unparked(fs)
    await expectOnlyChildGone(storage, opened)
  },
)

test.each(CHILD_CLOSES)(
  "a workspace unmounted while it detaches leaves the park to the others$how",
  async ({ errorOnStop }) => {
    const storage = withBrowserStorage()
    const opened = await openWithChild(storage, "park-unmount-detach")
    opened.child.errorOnStop = errorOnStop
    const { fs, page } = opened
    const held = opened.holdChild([OpfsIoKind.DETACH])
    page.emit(PageSignal.Hidden)
    await held.entered
    await opened.unmount()

    await parked(fs)
    expect(diskLocksHeld(storage)).toEqual([])
    page.emit(PageSignal.Visible)
    await unparked(fs)
    await expectOnlyChildGone(storage, opened)
  },
)

test.each(CHILD_CLOSES)(
  "a workspace unmounted while parked does not hold up the reattach$how",
  async ({ errorOnStop }) => {
    const storage = withBrowserStorage()
    const opened = await openWithChild(storage, "park-unmount-parked")
    opened.child.errorOnStop = errorOnStop
    const { fs, page } = opened
    page.emit(PageSignal.Hidden)
    await parked(fs)
    await opened.unmount()
    page.emit(PageSignal.Visible)
    await unparked(fs)
    await expectOnlyChildGone(storage, opened)
  },
)

test.each(CHILD_CLOSES)(
  "a workspace unmounted while another reattaches does not take its lock back$how",
  async ({ errorOnStop }) => {
    const storage = withBrowserStorage()
    const opened = await openWithChild(storage, "park-unmount-other")
    opened.child.errorOnStop = errorOnStop
    const { fs, page, io } = opened
    page.emit(PageSignal.Hidden)
    await parked(fs)
    const held = io[0]!.hold([OpfsIoKind.OPEN])
    page.emit(PageSignal.Visible)
    await held.entered
    await opened.unmount()
    const childLock = workspaceLockName(opened.spec.workspace)
    const childRequests = () => storage.locks.requested.filter((name) => name === childLock).length
    const before = childRequests()
    held.release()
    await unparked(fs)
    expect(childRequests()).toBe(before)
    await expectOnlyChildGone(storage, opened)
  },
)

test.each(CHILD_CLOSES)(
  "a workspace unmounted while it reattaches frees its lock$how",
  async ({ errorOnStop }) => {
    const storage = withBrowserStorage()
    const opened = await openWithChild(storage, "park-unmount-reattach")
    opened.child.errorOnStop = errorOnStop
    const { fs, page } = opened
    page.emit(PageSignal.Hidden)
    await parked(fs)
    const held = opened.holdChild([OpfsIoKind.OPEN])
    page.emit(PageSignal.Visible)
    await held.entered
    // The unmount stops the I/O Worker, which never gets to the held `OPEN`.
    await opened.unmount()
    await unparked(fs)
    await expectOnlyChildGone(storage, opened)
  },
)

test("a workspace unmounted while another reattaches can be opened and removed at once", async () => {
  const storage = withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const { id } = await workspaces.create({ name: "child" })
  const retaken = Promise.withResolvers<void>()
  const checked = Promise.withResolvers<void>()
  releases.push(checked.resolve)
  let unmounted = false
  // Were the child's lock taken back, it would stay held until the checks below are done.
  const Kernel = kernelWorkerClass({
    host: {
      lockDisk: async (workspace, ...rest) => {
        const locked = await lockEligibleDisk(workspace, ...rest)
        if (!unmounted || workspace !== id) return locked
        retaken.resolve()
        await checked.promise
        return locked
      },
    },
  })
  const { fs, page, io, losses } = open(storage, "park-unmount-remove", { Kernel })
  await fs.ready()
  const mounted = await fs.mounts.mount(diskMount(id))
  await fs.writeFile("/mnt/child.txt", "child")
  page.emit(PageSignal.Hidden)
  await parked(fs)
  const held = io[0]!.hold([OpfsIoKind.OPEN])
  page.emit(PageSignal.Visible)
  await held.entered
  await fs.mounts.unmount(mounted.id)
  unmounted = true
  held.release()
  await Promise.race([unparked(fs), retaken.promise])

  const other = open(storage, "park-unmount-remove-other")
  await other.fs.ready()
  const elsewhere = await other.fs.mounts.mount(diskMount(id))
  expect(await text(other.fs, "/mnt/child.txt")).toBe("child")
  await other.fs.mounts.unmount(elsewhere.id)
  expect(await workspaces.remove(id)).toEqual({ status: "deleted" })
  checked.resolve()
  await unparked(fs)
  expect(losses).toEqual([])
})

test("a page comes back though an unmounted workspace's I/O Worker cannot be stopped", async () => {
  const storage = withBrowserStorage()
  const opened = await openWithChild(storage, "park-unmount-stuck")
  const { fs, page, child, losses } = opened
  child.refuseStop = true
  const held = opened.holdChild([OpfsIoKind.DETACH])
  page.emit(PageSignal.Hidden)
  await held.entered
  const unmounting = opened.unmount().catch(() => {})
  await child.stopping.promise
  const write = fs.writeFile("/late.txt", "late").then(() => fs.sync())
  page.emit(PageSignal.Visible)
  await write
  expect(await text(fs, "/late.txt")).toBe("late")
  expect(losses).toEqual([])
  // Its Worker may still have the files open, so the lock stays until the page stops it.
  const childLock = workspaceLockName(opened.spec.workspace)
  expect(storage.locks.held(childLock)).toBe(true)

  child.refuseStop = false
  await fs.dispose()
  await unmounting
  expect(diskLocksHeld(storage)).toEqual([])
})

test("a diskfs mount while parked waits for the reattach", async () => {
  const storage = withBrowserStorage()
  const { fs, page } = open(storage, "park-mount-late", { Kernel: uncataloguedKernel() })
  await fs.ready()
  page.emit(PageSignal.Hidden)
  await parked(fs)
  let settled = false
  const mounting = fs.mounts.mount(diskMount("park-mount-late-child"))
  void mounting.finally(() => (settled = true))
  await settle()
  expect(settled).toBe(false)
  expect(diskLocksHeld(storage)).toEqual([])

  page.emit(PageSignal.Visible)
  await unparked(fs)
  await mounting
  await fs.writeFile("/mnt/child.txt", "child")
  expect(await text(fs, "/mnt/child.txt")).toBe("child")
  expect(diskLocksHeld(storage)).toHaveLength(2)
})

test("disposal fails a diskfs mount waiting on parked storage", async () => {
  const storage = withBrowserStorage()
  const { fs, page } = open(storage, "park-mount-dispose", { Kernel: uncataloguedKernel() })
  await fs.ready()
  page.emit(PageSignal.Hidden)
  await parked(fs)
  const mounting = rejection(fs.mounts.mount(diskMount("park-mount-dispose-child")))
  await settle()

  await fs.dispose()
  expect(await mounting).toMatchObject({ errno: Errno.ECANCELED })
  expect(diskLocksHeld(storage)).toEqual([])
})

test("a park waits for a diskfs mount under way and then parks its volume too", async () => {
  const storage = withBrowserStorage()
  const Kernel = uncataloguedKernel()
  const { fs, page } = open(storage, "park-mount-busy", { Kernel, onBusy: "wait" })
  await fs.ready()
  const [rootLock] = diskLocksHeld(storage)
  const childLock = workspaceLockName("park-mount-busy-child")
  const other = Promise.withResolvers<void>()
  releases.push(other.resolve)
  void storage.locks.request(childLock, {}, () => other.promise)
  const mounting = fs.mounts.mount(diskMount("park-mount-busy-child"))
  await storage.locks.whenQueued(childLock)

  page.emit(PageSignal.Hidden)
  await fs.writeFile("/root.txt", "root")
  await fs.sync()
  expect(fs.state.parked).not.toBe(true)
  expect(storage.locks.held(rootLock!)).toBe(true)

  other.resolve()
  await mounting
  await parked(fs)
  expect(diskLocksHeld(storage)).toEqual([])
  page.emit(PageSignal.Visible)
  await unparked(fs)
  await fs.writeFile("/mnt/child.txt", "child")
  expect(await text(fs, "/mnt/child.txt")).toBe("child")
})

test("a page hidden while its filesystem opens abandons the opening", async () => {
  const storage = withBrowserStorage()
  const holder = open(storage, "park-hidden-start", { policy: "never" })
  await holder.fs.ready()
  const { fs, page } = open(storage, "park-hidden-start", { onBusy: "wait" })
  const opening = fs.ready()
  page.emit(PageSignal.Hidden)
  const error = await rejection(opening)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain("hidden")
  await fs.dispose().catch(() => {})
  expect(fs.state.status).toBe("disposed")
  expect(diskLocksHeld(storage)).toHaveLength(1)
  await holder.fs.writeFile("/holder.txt", "still open")
})

test("a page that never parks syncs on hidden and keeps its storage", async () => {
  const storage = withBrowserStorage()
  const { fs, page } = open(storage, "park-never", { policy: "never" })
  await fs.ready()
  let synced = 0
  const sync = fs.sync.bind(fs)
  fs.sync = () => {
    synced += 1
    return sync()
  }
  page.emit(PageSignal.Hidden)
  page.emit(PageSignal.Visible)
  expect(synced).toBe(1)
  expect(fs.state.parked).toBeUndefined()
  expect(diskLocksHeld(storage)).toHaveLength(1)
})

test("a page that is parking lets go of a clear that waits for its file open", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-stalled-clear")
  await fs.ready()
  const opening = Promise.withResolvers<void>()
  storage.hooks.onGetFile = (path) => {
    if (!isDiskfsOpfsExtentName(path.slice(path.lastIndexOf("/") + 1))) return
    storage.opfs.stallClear()
    opening.resolve()
  }
  // More than the one extent a new volume has, so that saving it opens another file.
  const saving = fs.writeFile("/pending.bin", new Uint8Array(EXTENT_SIZE + 1))
  void saving.then(() => fs.sync()).catch(() => {})
  await opening.promise
  page.emit(PageSignal.Hidden)
  await failed(fs)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
})

test("a park that waits for a commit lets go of a clear that starts meanwhile", async () => {
  const storage = withBrowserStorage()
  const { fs, page, io, losses } = open(storage, "park-late-clear")
  await fs.ready()
  const checked = Promise.withResolvers<void>()
  const checks = spyOn(OpfsExtentDisk.prototype, "check").mockImplementation(async () =>
    checked.resolve(),
  )
  try {
    const held = io[0]!.hold(WRITES)
    void fs.writeFileDurable("/pending.txt", enc.encode("pending")).catch(() => {})
    await held.entered
    page.emit(PageSignal.Hidden)
    await checked.promise
  } finally {
    checks.mockRestore()
  }
  storage.opfs.stallClear()
  await failed(fs)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
})

test("a storage check without a mounted volume read nothing, so it fails", async () => {
  await expect(checkDisks([])).rejects.toThrow("No OPFS volume is mounted")
})

/** What a filesystem opened through its public options tells the page while it opens. */
function openObserved(name: string, Kernel: ReturnType<typeof kernelWorkerClass> = defaultKernel) {
  const stages: RuntimeStartupStage[] = []
  const states: SharedFilesystemState["status"][] = []
  const fs = new SharedFilesystem(
    {
      worker: () => new Kernel() as unknown as Worker,
      opfsIo: () => new HeldOpfsWorker().asWorker(),
      storage: "opfs",
      name,
      workspaceOwnership: { onBusy: "error", park: "hidden" },
      onStateChange: ({ status }) => void states.push(status),
    },
    (stage) => void stages.push(stage),
  )
  cleanup.push(() => fs.dispose())
  return { fs, stages, states }
}

test("storage has joined the page's own lifecycle before its kernel can answer", async () => {
  const storage = withBrowserStorage()
  const watch = spyOn(pageLifecycle(), "watch")
  cleanup.push(() => watch.mockRestore())
  const { fs } = openObserved("park-joined")
  expect(watch).toHaveBeenCalledTimes(1)
  await fs.ready()
  await fs.writeFile("/kept.txt", "kept")
  expect(await watch.mock.calls[0]![0].park()).toBe(true)
  expect(diskLocksHeld(storage)).toEqual([])
})

test("storage in memory does not join the page lifecycle", async () => {
  const watch = spyOn(pageLifecycle(), "watch")
  cleanup.push(() => watch.mockRestore())
  const runtime = memoryRuntime()
  await runtime.filesystem.ready()
  expect(watch).not.toHaveBeenCalled()
})

test("a runtime created on a hidden page abandons its start and frees the page", async () => {
  const storage = withBrowserStorage()
  replaceGlobal(cleanup, "document", { visibilityState: "hidden", addEventListener() {} })
  const stages: RuntimeStartupStage[] = []
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: "park-hidden-runtime" },
    workspaceOwnership: { onBusy: "error", park: "hidden" },
    workers: {
      fs: () => new defaultKernel() as unknown as Worker,
      opfsIo: () => new HeldOpfsWorker().asWorker(),
    },
    onStartupStage: (stage) => void stages.push(stage),
  })
  cleanup.push(() => runtime.dispose())
  const error = await rejection(runtime.filesystem.ready())
  expect((error as Error).message).toContain("hidden")
  await runtime.dispose()
  expect(stages.at(-1)).toBe(RuntimeStartupStage.Failed)
  expect(stages).not.toContain(RuntimeStartupStage.Ready)
  expect(diskLocksHeld(storage)).toEqual([])
  expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)
})

/** When something happens to a filesystem that opens, relative to its kernel's answer to `init`. */
const Moment = { BEFORE: "before its kernel answers", BEHIND: "right behind its answer" } as const
type Moment = (typeof Moment)[keyof typeof Moment]
const moments = Object.values(Moment)

/** A kernel Worker that opens its volume and runs `act` around its answer to `init`. */
function interruptedKernel(
  moment: Moment,
  act: (kernel: InstanceType<typeof defaultKernel>) => unknown,
) {
  return class extends defaultKernel {
    private init: number | undefined

    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === KernelRequestType.INIT) this.init = message.id
      super.postMessage(message)
    }

    override deliver(data: unknown): void {
      const answer = data as { readonly id?: number }
      if (this.init === undefined || answer.id !== this.init) return super.deliver(data)
      if (moment === Moment.BEFORE) act(this)
      super.deliver(data)
      if (moment === Moment.BEHIND) queueMicrotask(() => act(this))
    }
  }
}

const dies = (kernel: InstanceType<typeof defaultKernel>) =>
  kernel.onerror?.(new ErrorEvent("error", { message: "kernel died" }))

test("a kernel that dies before its answer fails the open", async () => {
  const storage = withBrowserStorage()
  const Kernel = interruptedKernel(Moment.BEFORE, dies)
  const { fs, stages, states } = openObserved("park-dead-kernel", Kernel)
  const losses: OwnerLoss[] = []
  fs.onOwnershipLost = (loss) => losses.push(loss)
  expect(await rejection(fs.ready())).toMatchObject({
    message: expect.stringContaining("kernel died"),
  })
  await settle()
  expect(fs.state.status).toBe("failed")
  expect(states).not.toContain("ready")
  expect(stages).not.toContain(RuntimeStartupStage.Ready)
  expect(losses.map(({ reason }) => reason)).toEqual([OwnerLossReason.Fault])
  await fs.dispose().catch(() => {})
  expect(diskLocksHeld(storage)).toEqual([])
})

// The page takes a few microtasks from the kernel's answer to `ready`. A death in any of them has
// to fail the open; one after them loses storage that did open.
test("a kernel that dies behind its answer never reports ready once it has failed", async () => {
  const storage = withBrowserStorage()
  const outcomes: string[] = []
  for (let hops = 0; hops < 12; hops++) {
    const Kernel = interruptedKernel(Moment.BEHIND, async (kernel) => {
      for (let hop = 0; hop < hops; hop++) await undefined
      dies(kernel)
    })
    const { fs, states } = openObserved(`park-dead-behind-${hops}`, Kernel)
    const opened = await fs.ready().then(
      () => true,
      () => false,
    )
    await settle()
    expect(fs.state.status).toBe("failed")
    expect(states[0], `death after ${hops} microtasks`).toBe(opened ? "ready" : "failed")
    expect(states.lastIndexOf("ready")).toBe(opened ? 0 : -1)
    outcomes.push(states[0]!)
    await fs.dispose().catch(() => {})
  }
  // Deaths on both sides of `ready`, so the ones between them were tried too.
  expect(new Set(outcomes)).toEqual(new Set(["failed", "ready"]))
  expect(diskLocksHeld(storage)).toEqual([])
})

test.each(moments)("a runtime disposed %s never reports its storage ready", async (moment) => {
  const storage = withBrowserStorage()
  const stages: RuntimeStartupStage[] = []
  const states: SharedFilesystemState["status"][] = []
  const disposed = Promise.withResolvers<void>()
  const Kernel = interruptedKernel(moment, () => disposed.resolve(runtime.dispose()))
  const runtime = createRuntime({
    filesystem: {
      storage: "opfs",
      name: "park-disposed-runtime",
      onStateChange: ({ status }) => void states.push(status),
    },
    workers: {
      fs: () => new Kernel() as unknown as Worker,
      opfsIo: () => new HeldOpfsWorker().asWorker(),
    },
    onStartupStage: (stage) => void stages.push(stage),
  })
  cleanup.push(() => runtime.dispose())
  runtime.filesystem.ready().catch(() => {})
  await disposed.promise
  await settle()
  expect(states).not.toContain("ready")
  expect(states.at(-1)).toBe("disposed")
  expect(stages).not.toContain(RuntimeStartupStage.Ready)
  expect(diskLocksHeld(storage)).toEqual([])
})

test("a park whose code fails to load once parks the next time", async () => {
  const storage = withBrowserStorage()
  const failed = Promise.withResolvers<void>()
  let loads = 0
  const Kernel = kernelWorkerClass({
    host: {
      importStoragePark: async () => {
        if (++loads > 1) return import("../vfs/ownership/storage-park.js")
        failed.resolve()
        throw new TypeError("fetch failed")
      },
    },
  })
  const { fs, page } = open(storage, "park-reloaded", { Kernel })
  await fs.ready()
  page.emit(PageSignal.Hidden)
  await failed.promise
  await settle()
  expect(diskLocksHeld(storage)).toHaveLength(1)
  page.emit(PageSignal.Visible, PageSignal.Hidden)
  await parked(fs)
  expect(diskLocksHeld(storage)).toEqual([])
  expect(loads).toBe(2)
})
