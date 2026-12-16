import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import {
  PageLifecycle,
  PageSignal,
  type PageLifecycleSource,
  type StorageParkPolicy,
} from "../vfs/ownership/page-lifecycle.js"
import type { SharedFilesystemState } from "../browser/shared-fs-state.js"
import { DISKFS_OPFS_ROOT, OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import type { OpfsIoWorkerEngine } from "../vfs/diskfs/opfs-io-worker.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"
import { lockEligibleDisk } from "../vfs/worker/disk-open.js"
import { catalogMountHarness, diskMount, rejection } from "./fixtures/catalog-mount-harness.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, releases, withBrowserStorage } = catalogMountHarness(afterEach)
const dec = new TextDecoder()
const DISK_LOCK_PREFIX = workspaceLockName("")
/** Short enough that a park held up for good gives up at once. */
const SHORT_PARK_BUDGET_MS = 50
type OpfsIoKind = (typeof OpfsIoKind)[keyof typeof OpfsIoKind]
/** Requests that change a volume: one of them must reach the disk before a write is synced. */
const WRITES: readonly OpfsIoKind[] = [
  OpfsIoKind.PROVISION,
  OpfsIoKind.WRITE_RUNS,
  OpfsIoKind.PUBLISH_ROOT,
]

/** A page whose visibility the test drives. */
class FakePage implements PageLifecycleSource {
  private listener: ((signal: PageSignal) => void) | undefined
  listen(listener: (signal: PageSignal) => void): void {
    this.listener = listener
  }
  emit(signal: PageSignal): void {
    this.listener?.(signal)
  }
}

/** An OPFS I/O Worker that keeps every engine it attaches, and can hold one request kind. */
class HeldOpfsWorker extends TestOpfsWorker {
  readonly engines: OpfsIoWorkerEngine[] = []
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
  readonly page: FakePage
  readonly io: HeldOpfsWorker[]
  readonly losses: OwnerLoss[]
}

const defaultKernel = kernelWorkerClass()

function open(
  storage: FakeBrowserStorage,
  name: string,
  {
    policy = "hidden",
    Kernel = defaultKernel,
    onBusy = "error",
  }: {
    policy?: StorageParkPolicy
    Kernel?: ReturnType<typeof kernelWorkerClass>
    onBusy?: "error" | "wait"
  } = {},
): ParkedPage {
  void storage
  const page = new FakePage()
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
    new PageLifecycle(page),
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
  for await (const [name, entry] of disks.entries())
    if (entry.kind === "directory") names.push(name)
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
  const blocked = rejection(first.fs.writeFile("/blocked.txt", "never"))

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
  expect(await blocked).toBeInstanceOf(Error)
  // The lost runtime's teardown closes the volume it opened to compare, and lets the lock go.
  await first.fs.dispose().catch(() => {})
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

test("a park that outruns its budget keeps the volume mounted with nothing lost", async () => {
  const storage = withBrowserStorage()
  const Kernel = kernelWorkerClass({ host: { parkBudgetMs: SHORT_PARK_BUDGET_MS } })
  const { fs, io } = open(storage, "park-budget", { Kernel })
  await fs.ready()
  await fs.writeFile("/before.txt", "kept")
  const held = io[0]!.hold(WRITES)
  const write = fs.writeFile("/held.txt", "held").then(() => fs.sync())
  await held.entered
  expect(await fs.host.parkStorage()).toBe(false)
  held.release()
  await write
  await fs.writeFile("/after.txt", "written")
  await fs.sync()
  expect(diskLocksHeld(storage)).toHaveLength(1)
  expect(await text(fs, "/before.txt")).toBe("kept")
  expect(await text(fs, "/after.txt")).toBe("written")
})

test("disposal while a write waits at a parked gate ends the wait and stops the kernel", async () => {
  const storage = withBrowserStorage()
  const { fs, page } = open(storage, "park-dispose")
  await fs.ready()
  await fs.writeFile("/a.txt", "a")
  page.emit(PageSignal.Hidden)
  await parked(fs)
  const blocked = rejection(fs.writeFile("/blocked.txt", "never"))
  await fs.dispose().catch(() => {})
  expect(fs.stopped).toBe(true)
  expect(await blocked).toBeInstanceOf(Error)
  expect(diskLocksHeld(storage)).toEqual([])

  // The workspace opens again, with what the park committed.
  const again = open(storage, "park-dispose", { policy: "never" })
  await again.fs.ready()
  expect(await text(again.fs, "/a.txt")).toBe("a")
})

test("every mounted volume parks, or none does", async () => {
  const storage = withBrowserStorage()
  const Kernel = kernelWorkerClass({
    host: {
      parkBudgetMs: SHORT_PARK_BUDGET_MS,
      lockDisk: (workspace, spec, config, signal) =>
        lockEligibleDisk(workspace, { ...spec, backend: "opfs", catalog: false }, config, signal),
    },
  })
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
  expect(await fs.host.parkStorage()).toBe(false)
  held.release()
  await write
  expect(diskLocksHeld(storage)).toHaveLength(2)
  expect(await text(fs, "/root.txt")).toBe("root")

  page.emit(PageSignal.Hidden)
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
