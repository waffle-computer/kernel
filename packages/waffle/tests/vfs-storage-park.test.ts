import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { DrivenPage } from "./fixtures/driven-page.js"
import {
  PageLifecycle,
  PageSignal,
  type StorageParkPolicy,
} from "../vfs/ownership/page-lifecycle.js"
import type { SharedFilesystemState } from "../browser/shared-fs-state.js"
import { DISKFS_OPFS_META, DISKFS_OPFS_ROOT, OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import type { OpfsIoWorkerEngine } from "../vfs/diskfs/opfs-io-worker.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"
import { WORKSPACE_TAKEOVER_CHANNEL } from "../vfs/ownership/takeover.js"
import type { WorkspaceReleaseHandler } from "../vfs/public/types.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { lockEligibleDisk } from "../vfs/worker/disk-open.js"
import { Errno } from "../vfs/errno.js"
import { catalogMountHarness, diskMount, rejection } from "./fixtures/catalog-mount-harness.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { until } from "./fixtures/presence-pages.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, releases, withBrowserStorage } = catalogMountHarness(afterEach)
const dec = new TextDecoder()
const enc = new TextEncoder()
const DISK_LOCK_PREFIX = workspaceLockName("")
/** Short enough that a park held up for good gives up at once. */
const SHORT_PARK_BUDGET_MS = 50
/** Long enough that no takeover in these tests runs out of time. */
const TAKEOVER_MS = 10_000
type OpfsIoKind = (typeof OpfsIoKind)[keyof typeof OpfsIoKind]
/** Requests that change a volume: one of them must reach the disk before a write is synced. */
const WRITES: readonly OpfsIoKind[] = [
  OpfsIoKind.PROVISION,
  OpfsIoKind.WRITE_RUNS,
  OpfsIoKind.PUBLISH_ROOT,
]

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
    onReleaseRequest,
  }: {
    policy?: StorageParkPolicy
    Kernel?: ReturnType<typeof kernelWorkerClass>
    onBusy?: "error" | "wait"
    page?: DrivenPage
    lifecycle?: Pick<PageLifecycle, "watch">
    onReleaseRequest?: WorkspaceReleaseHandler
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
      workspaceOwnership: {
        onBusy,
        park: policy,
        ...(onReleaseRequest ? { onReleaseRequest, releaseTimeoutMs: TAKEOVER_MS } : {}),
      },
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

  await fs.dispose()
  expect(losses).toEqual([])
  expect(diskLocksHeld(storage)).toEqual([])
})

/** The workspace behind the one workspace lock held now. */
function heldWorkspace(storage: FakeBrowserStorage): string {
  const [lock] = diskLocksHeld(storage)
  return lock!.slice(DISK_LOCK_PREFIX.length)
}

/** Takeover requests and the owners that acknowledged one, as the coordination channel carries them. */
function watchTakeovers() {
  const channel = new BroadcastChannel(WORKSPACE_TAKEOVER_CHANNEL)
  const requested = Promise.withResolvers<{
    readonly requestId: string
    readonly volumeId: string
  }>()
  const acknowledged = Promise.withResolvers<void>()
  const acks: string[] = []
  channel.addEventListener("message", (event: MessageEvent) => {
    const message = event.data as {
      readonly kind?: string
      readonly ownerId?: string
      readonly requestId?: string
      readonly volumeId?: string
    }
    if (message.kind === "takeover-request")
      requested.resolve({ requestId: message.requestId ?? "", volumeId: message.volumeId ?? "" })
    if (message.kind !== "takeover-ack") return
    acks.push(message.ownerId ?? "")
    acknowledged.resolve()
  })
  cleanup.push(() => channel.close())
  /** Answer the request as another tab's owner that let the workspace go. */
  const released = async (ownerId: string) => {
    const { requestId, volumeId } = await requested.promise
    channel.postMessage({
      kind: "takeover-released",
      requestId,
      volumeId,
      ownerId,
      receipt: { volume: volumeId, commit: "1", throughMutation: "1" },
    })
  }
  return { requested: requested.promise, acknowledged: acknowledged.promise, acks, released }
}

test("a parked runtime leaves a takeover to the lock, and the requester takes it once free", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-takeover-parked")
  await fs.ready()
  await fs.writeFile("/a.txt", "a")
  const id = heldWorkspace(storage)
  page.emit(PageSignal.Hidden)
  await parked(fs)
  // Applied in memory: a commit for a takeover would wait at the parked gate.
  await fs.writeFile("/parked.txt", "in memory")
  // Another tab holds the lock the park let go, so the requester asks over the channel.
  const holder = Promise.withResolvers<void>()
  releases.push(holder.resolve)
  void storage.locks.request(workspaceLockName(id), {}, () => holder.promise)
  const watch = watchTakeovers()
  const takeover = createBrowserWorkspacesApi().requestTakeover(id, { timeoutMs: TAKEOVER_MS })
  await watch.requested
  await settle()
  holder.resolve()
  // The other tab that held the lock answers as its owner, so the requester need not wait out
  // its grace for owners that never acknowledged.
  await until(() => !storage.locks.held(workspaceLockName(id)), "the other tab lets the lock go")
  await watch.released("other-tab")
  expect(await takeover).toMatchObject({ status: "released" })
  expect(watch.acks).toEqual([])

  page.emit(PageSignal.Visible)
  await unparked(fs)
  await fs.sync()
  expect(await text(fs, "/parked.txt")).toBe("in memory")
  expect(losses).toEqual([])
})

test("a runtime answers a takeover once its reattach has the lock back, before it reopens", async () => {
  const storage = withBrowserStorage()
  const { fs, page, losses } = open(storage, "park-takeover-reattaching")
  await fs.ready()
  await fs.writeFile("/a.txt", "a")
  const id = heldWorkspace(storage)
  page.emit(PageSignal.Hidden)
  await parked(fs)
  const [volume] = await volumeDirectories(storage)
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT)
  const meta = await (await disks.getDirectoryHandle(volume!)).getFileHandle(DISKFS_OPFS_META)
  // Another handle still holds `meta`, so the reattach waits to reopen with the lock taken back.
  const stray = await meta.createSyncAccessHandle()
  const contended = Promise.withResolvers<void>()
  storage.hooks.onOpenSyncAccessHandle = (path) => {
    if (path.endsWith(`/${DISKFS_OPFS_META}`)) contended.resolve()
  }
  page.emit(PageSignal.Visible)
  await contended.promise
  expect(fs.state.parked).toBe(true)
  expect(diskLocksHeld(storage)).toHaveLength(1)

  const watch = watchTakeovers()
  const takeover = createBrowserWorkspacesApi().requestTakeover(id, { timeoutMs: TAKEOVER_MS })
  // The kernel holding the lock acknowledges, so the requester waits for its answer.
  await watch.acknowledged
  stray.close()
  expect(await takeover).toMatchObject({ status: "released" })
  expect(losses).toEqual([
    { reason: OwnerLossReason.Fault, message: expect.stringContaining("taken over") },
  ])
})

test("a page that hides while its owner weighs a takeover keeps storage for the takeover", async () => {
  const storage = withBrowserStorage()
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<"release" | "decline">()
  releases.push(() => answer.resolve("decline"))
  const onReleaseRequest = () => {
    asked.resolve()
    return answer.promise
  }
  const { fs } = open(storage, "park-takeover-consent", { onReleaseRequest })
  await fs.ready()
  await fs.writeFile("/a.txt", "a")
  const id = heldWorkspace(storage)
  const takeover = createBrowserWorkspacesApi().requestTakeover(id, { timeoutMs: TAKEOVER_MS })
  await asked.promise

  expect(await fs.host.parkStorage()).toBe(false)
  expect(diskLocksHeld(storage)).toEqual([workspaceLockName(id)])
  answer.resolve("release")
  expect(await takeover).toMatchObject({ status: "released", lastCommit: { kind: "durable" } })
  expect(fs.ownershipLost).toBe(true)
  expect(diskLocksHeld(storage)).toEqual([])
})

test("a takeover that arrives while a park closes its gates wins, and the park keeps storage", async () => {
  const storage = withBrowserStorage()
  const Kernel = kernelWorkerClass({ host: { parkBudgetMs: TAKEOVER_MS } })
  const { fs, io } = open(storage, "park-takeover-closing", { Kernel })
  await fs.ready()
  await fs.writeFile("/a.txt", "a")
  const id = heldWorkspace(storage)
  const held = io[0]!.hold(WRITES)
  const write = fs.writeFile("/held.txt", "held").then(() => fs.sync())
  await held.entered
  const parking = fs.host.parkStorage()
  const watch = watchTakeovers()
  const takeover = createBrowserWorkspacesApi().requestTakeover(id, { timeoutMs: TAKEOVER_MS })
  await watch.acknowledged
  held.release()

  expect(await parking).toBe(false)
  await write
  expect(await takeover).toMatchObject({ status: "released", lastCommit: { kind: "durable" } })
  expect(fs.ownershipLost).toBe(true)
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

test("a park that finds a diskfs mount under way keeps storage", async () => {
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

  expect(await fs.host.parkStorage()).toBe(false)
  expect(storage.locks.held(rootLock!)).toBe(true)
  other.resolve()
  await mounting
  await fs.writeFile("/mnt/child.txt", "child")
  page.emit(PageSignal.Hidden)
  await parked(fs)
  expect(diskLocksHeld(storage)).toEqual([])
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
