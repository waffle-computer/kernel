import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { SharedFilesystemStatus } from "../browser/shared-fs-state.js"
import { PageLifecycle, PageSignal, StorageParkPolicy } from "../vfs/ownership/page-lifecycle.js"
import { PresenceRole, PagePresence, type PresenceStartup } from "../vfs/ownership/presence.js"
import { PRESENCE_REVISION } from "../vfs/ownership/presence-protocol.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { catalogMountHarness } from "./fixtures/catalog-mount-harness.js"
import { DrivenPage } from "./fixtures/driven-page.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { loseAtStartup } from "./fixtures/opfs-volume.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { ChannelHub, until } from "./fixtures/presence-pages.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)
const Kernel = kernelWorkerClass()
const WORKSPACE = "presence-park"
/** A window for `here` no test outlives: a busy machine cannot make it end before the answer. */
const ENDLESS_MS = 600_000
/** A window that ends soon, for a page that should start because no leader answers. */
const SHORT_MS = 30
const dec = new TextDecoder()

/** A page whose presence starts real persistent filesystems on the shared fake storage. */
class StoragePage {
  readonly page = new DrivenPage()
  readonly lifecycle = new PageLifecycle(this.page)
  readonly presence: PagePresence
  readonly started: SharedFilesystem[] = []
  readonly losses: OwnerLoss[] = []
  readonly suspended = false
  readonly closed = false
  /** How long the page's next join waits for `here`. */
  probeWindowMs = ENDLESS_MS

  constructor(
    storage: FakeBrowserStorage,
    hub: ChannelHub,
    readonly name: string,
    private readonly park: StorageParkPolicy,
  ) {
    const probeWindow = () => this.probeWindowMs
    this.presence = new PagePresence(
      WORKSPACE,
      { start: (startup) => this.start(startup) },
      {
        locks: storage.locks as unknown as LockManager,
        lifecycle: this.lifecycle,
        ledBefore: () => true,
        rememberLed: () => {},
        channel: (channel, receive) => hub.open(this, channel, receive),
        newId: () => name,
        revision: PRESENCE_REVISION,
        get probeWindowMs() {
          return probeWindow()
        },
        quietWindowMs: 30,
        suspendedLeaderMs: 5_000,
        livenessRetryMs: 2,
      },
    )
    cleanup.push(() => this.presence.leave())
  }

  get filesystem(): SharedFilesystem | undefined {
    return this.started.at(-1)
  }

  private async start({ signal, onStartupStage }: PresenceStartup): Promise<SharedFilesystem> {
    const filesystem = new SharedFilesystem(
      {
        worker: () => new Kernel() as unknown as Worker,
        opfsIo: testOpfsWorker,
        storage: "opfs",
        name: WORKSPACE,
        workspaceOwnership: { onBusy: "wait", park: this.park, signal },
      },
      onStartupStage,
      undefined,
      false,
      this.lifecycle,
    )
    filesystem.onOwnershipLost = (loss) => this.losses.push(loss)
    this.started.push(filesystem)
    try {
      await filesystem.ready()
    } catch (error) {
      await filesystem.dispose().catch(() => {})
      throw error
    }
    return filesystem
  }
}

async function text(filesystem: SharedFilesystem, path: string): Promise<string> {
  return dec.decode(await filesystem.readFile(path))
}

test("a parked leader's follower boots from its commit, and the superseded leader follows it", async () => {
  const storage = withBrowserStorage()
  const hub = new ChannelHub()
  const a = new StoragePage(storage, hub, "a", StorageParkPolicy.Hidden)
  await until(() => a.presence.state.role === PresenceRole.Leader, "a leads")
  await until(
    () => a.filesystem?.state.status === SharedFilesystemStatus.Ready,
    "a's filesystem is ready",
  )
  await a.filesystem!.writeFile("/a.txt", "written by a")
  const b = new StoragePage(storage, hub, "b", StorageParkPolicy.Never)
  await until(() => b.presence.state.role === PresenceRole.Follower, "b follows a")
  expect(b.started).toHaveLength(0)
  // b joins again once a lets go of the leader lock, and a parked a answers nothing. The fake locks
  // show b's own shared hold of that lock as exclusive, so b waits out its window before it starts.
  b.probeWindowMs = SHORT_MS

  a.page.emit(PageSignal.Hidden)
  await until(() => a.presence.state.role === PresenceRole.Parked, "a parks")
  expect(a.filesystem!.state).toMatchObject({ status: SharedFilesystemStatus.Ready, parked: true })
  await until(() => b.presence.state.role === PresenceRole.Leader, "b leads")
  await until(
    () => b.filesystem?.state.status === SharedFilesystemStatus.Ready,
    "b's filesystem is ready",
  )
  expect(await text(b.filesystem!, "/a.txt")).toBe("written by a")
  await b.filesystem!.writeFile("/b.txt", "written by b")

  a.page.emit(PageSignal.Visible)
  await until(
    () => a.presence.state.role === PresenceRole.Follower && a.presence.state.leaderId === "b",
    "a follows b",
  )
  expect(a.losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.Superseded])
  expect(a.filesystem!.state.status).toBe(SharedFilesystemStatus.Disposed)
  expect(a.started).toHaveLength(1)
  expect(b.presence.state.role).toBe(PresenceRole.Leader)
  expect(await text(b.filesystem!, "/b.txt")).toBe("written by b")
})

test("a parked leader that nobody replaced reattaches in place and leads again", async () => {
  const storage = withBrowserStorage()
  const hub = new ChannelHub()
  const a = new StoragePage(storage, hub, "a", StorageParkPolicy.Hidden)
  await until(() => a.presence.state.role === PresenceRole.Leader, "a leads")
  await until(
    () => a.filesystem?.state.status === SharedFilesystemStatus.Ready,
    "a's filesystem is ready",
  )
  a.page.emit(PageSignal.Hidden)
  await until(() => a.presence.state.role === PresenceRole.Parked, "a parks")
  const late = a.filesystem!.writeFile("/late.txt", "late")
  a.page.emit(PageSignal.Visible)
  await until(() => a.presence.state.role === PresenceRole.Leader, "a leads again")
  await late
  expect(a.started).toHaveLength(1)
  expect(a.filesystem!.state).toMatchObject({ status: SharedFilesystemStatus.Ready, parked: false })
  expect(await text(a.filesystem!, "/late.txt")).toBe("late")
})

test("storage lost while a leader starts ends presence with the loss after one start", async () => {
  const storage = withBrowserStorage()
  loseAtStartup(storage)
  const page = new StoragePage(storage, new ChannelHub(), "a", StorageParkPolicy.Never)
  await until(() => page.presence.state.role === PresenceRole.Ended, "presence ends")
  expect(page.presence.state.error).toBeInstanceOf(VfsOwnerLostError)
  expect(page.losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(page.started).toHaveLength(1)
})
