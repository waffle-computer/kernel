import { afterEach, expect, test } from "bun:test"
import type { FakeOpfsDirectory } from "../../../tools/waffle-sim/origin/opfs.ts"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { WorkerLifetimeType } from "../core/worker-exit-lock.js"
import {
  DISKFS_OPFS_ROOT,
  WORKSPACE_CATALOG_DIR,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import { WORKSPACE_CATALOG_LOCK_NAME } from "../vfs/diskfs/workspace-catalog.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { RuntimeStartupStage } from "../vfs/shared/startup-stage.js"
import { lockEligibleDisk } from "../vfs/worker/disk-open.js"
import type { HoldKernelLifetime } from "../vfs/worker/exit-lock.js"
import { installVfsKernelWorker } from "../vfs/worker/kernel-worker.js"
import type { KernelExitLockMessage } from "../vfs/worker/protocol.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { catalogMountHarness, diskMount, rejection } from "./fixtures/catalog-mount-harness.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { lockReleased } from "./fixtures/opfs-volume.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)

const ignore = (): void => {}
const WORKSPACE = "queued"
const LOCK = workspaceLockName(WORKSPACE)

/** What a browser says when it cannot reach the site's storage for a moment. */
const unknownError = () => new DOMException("A transient failure", "UnknownError")

type KernelScope = Parameters<typeof installVfsKernelWorker>[0]

/** A kernel Worker in this realm that takes its lifetime locks when the page asks, as a real one. */
function kernelWorker(host?: Parameters<typeof installVfsKernelWorker>[1]): Worker {
  const listeners = { onmessage: undefined as ((event: MessageEvent) => void) | undefined }
  const event = (data: unknown) => new MessageEvent("message", { data })
  const scope: KernelScope = {
    onmessage: null,
    postMessage: (message) => queueMicrotask(() => listeners.onmessage?.(event(message))),
  }
  const kernel = installVfsKernelWorker(scope, host)
  const worker = Object.assign(listeners, {
    postMessage: (message: unknown) => scope.onmessage?.(event(message)),
    terminate: () => void kernel.dispose().catch(ignore),
    addEventListener: ignore,
    removeEventListener: ignore,
  })
  return worker as unknown as Worker
}

/** A filesystem whose kernel is `worker`, with its startup stages and losses in order. */
function openFilesystem(
  worker: Worker,
  storage: "memory" | "opfs",
  onStage: (stage: RuntimeStartupStage) => void = ignore,
) {
  const fs = new SharedFilesystem(
    {
      worker: () => worker,
      opfsIo: testOpfsWorker,
      storage,
      name: WORKSPACE,
      workspaceOwnership: { onBusy: "wait" },
    },
    onStage,
  )
  const losses: OwnerLoss[] = []
  fs.onOwnershipLost = (loss) => losses.push(loss)
  cleanup.push(() => fs.dispose())
  return { fs, losses }
}

const reasons = (losses: readonly OwnerLoss[]) => losses.map(({ reason }) => reason)

/** Nothing was opened, looked up for writing or created in the storage made since the clear. */
function expectUntouched(storage: FakeBrowserStorage): void {
  expect(storage.openedSyncHandles).toEqual([])
  // New storage gets a name of its own, so the old one's is not enough to look for.
  expect(storage.opfs.names()).toEqual([])
  expect(storage.opfs.originBroken).toBe(false)
}

/**
 * Start a volume behind another owner's lock, free that lock, and change the site's data once the
 * start reaches `when`.
 */
async function openedAcross(
  when: RuntimeStartupStage,
  change: (storage: FakeBrowserStorage) => void,
) {
  const storage = withBrowserStorage()
  const holder = Promise.withResolvers<void>()
  void storage.locks.request(LOCK, {}, () => holder.promise)
  const stages: RuntimeStartupStage[] = []
  const { fs, losses } = openFilesystem(kernelWorker(), "opfs", (stage) => {
    stages.push(stage)
    if (stage === when) {
      storage.openedSyncHandles.length = 0
      change(storage)
    }
    if (stage === RuntimeStartupStage.LockWaiting) holder.resolve()
  })
  const failure = await fs.ready().then(ignore, (error: unknown) => error)
  expect(stages).toContain(when)
  return { storage, stages, losses, failure }
}

test("a lock from before a clear that split the site opens no file", async () => {
  const { storage, stages, losses, failure } = await openedAcross(
    RuntimeStartupStage.LockWaiting,
    ({ opfs }) => opfs.clearBucket(),
  )
  expect(failure).toBeInstanceOf(VfsOwnerLostError)
  expect(reasons(losses)).toEqual([OwnerLossReason.StorageLost])
  expect(stages).not.toContain(RuntimeStartupStage.LockAcquired)
  expectUntouched(storage)
  await lockReleased(storage, LOCK)
})

test("a clear that split the site between the check under the lock and `OPEN` opens no file", async () => {
  // The page hears of the lock before it hands the kernel an I/O Worker, so `OPEN` comes later.
  const { storage, losses, failure } = await openedAcross(
    RuntimeStartupStage.LockAcquired,
    ({ opfs }) => opfs.clearBucket(),
  )
  expect(failure).toBeInstanceOf(VfsOwnerLostError)
  expect(reasons(losses)).toEqual([OwnerLossReason.StorageLost])
  expectUntouched(storage)
  await lockReleased(storage, LOCK)
})

test("a clear in WebKit, which keeps the locks, before `OPEN` starts on the new storage", async () => {
  const { storage, losses, failure } = await openedAcross(
    RuntimeStartupStage.LockAcquired,
    ({ opfs }) => opfs.clearAndSever(),
  )
  expect(failure).toBeUndefined()
  expect(losses).toEqual([])
  expect(storage.locks.held(LOCK)).toBe(true)
  expect(storage.opfs.originBroken).toBe(false)
})

test.each([RuntimeStartupStage.LockWaiting, RuntimeStartupStage.LockAcquired])(
  "a start at %s goes on when its root handle turns invalid with nothing cleared",
  async (when) => {
    const { storage, losses, failure } = await openedAcross(when, ({ opfs }) =>
      opfs.restartProcess(),
    )
    expect(failure).toBeUndefined()
    expect(losses).toEqual([])
    expect(storage.locks.held(LOCK)).toBe(true)
  },
)

/** Call `at` before every call a start makes on the site's storage, and after each opened file. */
function onEveryStorageCall(storage: FakeBrowserStorage, at: (call: string) => void): void {
  storage.setGetDirectory(() => {
    at("root")
    return Promise.resolve(storage.opfs.handle())
  })
  storage.hooks.onGetDirectory = (path) => at(`directory ${path}`)
  storage.hooks.onGetFile = (path) => at(`file ${path}`)
  storage.hooks.onList = (path) => at(`list ${path}`)
  storage.hooks.onOpenSyncAccessHandle = (path) => at(`open ${path}`)
  storage.hooks.onSyncHandleOpened = (path) => at(`opened ${path}`)
}

/** Start a workspace and save, clearing the site's data at its storage call `step`. */
async function startClearedAt(step: number, clear: (storage: FakeBrowserStorage) => void) {
  const storage = withBrowserStorage()
  let calls = 0
  let clearedAt: string | undefined
  onEveryStorageCall(storage, (call) => {
    if (calls++ !== step) return
    clearedAt = call
    clear(storage)
  })
  const { fs, losses } = openFilesystem(kernelWorker(), "opfs")
  const failure = await fs
    .ready()
    .then(() => fs.writeFile("/kept.txt", "kept"))
    .then(() => fs.sync())
    .then(ignore, (error: unknown) => error)
  const wroteNewStorage = storage.opfs.names().length > 0
  await fs.dispose().catch(ignore)
  return { clearedAt, failure, losses: reasons(losses), wroteNewStorage }
}

/** The storage calls at which a start still goes on after a clear, besides its first. */
const GOES_ON: readonly [string, (storage: FakeBrowserStorage) => void, string[]][] = [
  ["Chromium", ({ opfs }) => opfs.clearBucket(), []],
  // The I/O Worker's first two, before it compares its root with the clone `OPEN` carries.
  ["WebKit", ({ opfs }) => opfs.clearAndSever(), ["root", "list "]],
]

test.each(GOES_ON)(
  "a clear in %s at any storage call of a start reaches the new storage only if it goes on there",
  async (_, clear, goesOn) => {
    // Before the first lookup the start knows no older storage, so it runs on the new one.
    expect(await startClearedAt(0, clear)).toMatchObject({ clearedAt: "root", failure: undefined })
    const seen: string[] = []
    const wentOn: string[] = []
    for (let step = 1; ; step++) {
      const { clearedAt, failure, losses, wroteNewStorage } = await startClearedAt(step, clear)
      if (!clearedAt) break
      seen.push(clearedAt)
      const failed = failure instanceof Error
      expect({ clearedAt, wroteNewStorage }).toEqual({ clearedAt, wroteNewStorage: !failed })
      if (!failed) wentOn.push(clearedAt)
      // WebKit fails a catalog read through an old handle, before the start holds any lock.
      if (!failed || clearedAt === `directory ${WORKSPACE_CATALOG_DIR}`) continue
      expect({ clearedAt, losses }).toEqual({ clearedAt, losses: [OwnerLossReason.StorageLost] })
    }
    expect(wentOn).toEqual(goesOn)
    expect(seen).toContain(`opened ${DISKFS_OPFS_ROOT}/${WORKSPACE}/meta`)
  },
)

test("a lock that outlives a clear of the files alone opens the workspace", async () => {
  const { stages, losses, failure } = await openedAcross(
    RuntimeStartupStage.LockWaiting,
    ({ opfs }) => opfs.clearFiles(),
  )
  expect(failure).toBeUndefined()
  expect(losses).toEqual([])
  expect(stages).toContain(RuntimeStartupStage.StorageReady)
})

/** How a page has a kernel Worker take its first lock: one it started itself, or an app's. */
const FIRST_LOCKS = {
  "lifetime locks": (mountsDisk: boolean) =>
    ({
      type: WorkerLifetimeType.HOLD,
      arm: { exit: "kernel-exit", anchors: [] },
      mountsDisk,
    }) satisfies HoldKernelLifetime,
  "exit lock": (mountsDisk: boolean) =>
    ({ type: "holdExitLock", name: "kernel-exit", mountsDisk }) satisfies KernelExitLockMessage,
}

for (const [what, request] of Object.entries(FIRST_LOCKS))
  test(`a clear between a kernel's ${what} and its first mount is found`, async () => {
    const storage = withBrowserStorage()
    const worker = kernelWorker()
    worker.postMessage(request(true))
    storage.opfs.clearBucket()
    const { fs, losses } = openFilesystem(worker, "opfs")
    expect(await rejection(fs.ready())).toBeInstanceOf(VfsOwnerLostError)
    expect(reasons(losses)).toEqual([OwnerLossReason.StorageLost])
    expectUntouched(storage)
    expect(storage.locks.held(LOCK)).toBe(false)
  })

test("a start from before a clear never calls a new page's unfinished catalog damaged", async () => {
  const storage = withBrowserStorage()
  const worker = kernelWorker()
  worker.postMessage(FIRST_LOCKS["exit lock"](true))
  storage.opfs.clearBucket()
  // A page opened since is writing its first catalog, under a lock the old kernel cannot see.
  storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
  const catalog = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  const torn = new Uint8Array([1, 2, 3])
  for (const slot of [0, 1] as const) catalog.setFile(workspaceCatalogSlotName(slot), torn)
  const { fs, losses } = openFilesystem(worker, "opfs")
  expect(await rejection(fs.ready())).toBeInstanceOf(VfsOwnerLostError)
  expect(reasons(losses)).toEqual([OwnerLossReason.StorageLost])
  expect(storage.locks.requested).not.toContain(WORKSPACE_CATALOG_LOCK_NAME)
  expect(storage.openedSyncHandles).toEqual([])
})

for (const [what, request] of Object.entries(FIRST_LOCKS))
  test(`a kernel that mounts a disk takes no ${what} until the browser named the site's root`, async () => {
    const storage = withBrowserStorage()
    const root = Promise.withResolvers<FakeOpfsDirectory>()
    storage.setGetDirectory(() => root.promise)
    const worker = kernelWorker()
    worker.postMessage(request(true))
    await Bun.sleep(0)
    expect(storage.locks.requested).toEqual([])
    // A clear now replaces the locks the kernel has yet to ask for as well.
    storage.opfs.clearBucket()
    root.resolve(storage.opfs.handle())
    storage.setGetDirectory(undefined)
    const { fs, losses } = openFilesystem(worker, "opfs")
    await fs.ready()
    expect(storage.locks.requested).toContain("kernel-exit")
    expect(losses).toEqual([])
  })

for (const [what, request] of Object.entries(FIRST_LOCKS))
  test(`a kernel without a disk takes its ${what} without waiting for the site's root`, async () => {
    const storage = withBrowserStorage()
    storage.setGetDirectory(() => new Promise(ignore))
    kernelWorker().postMessage(request(false))
    await Bun.sleep(0)
    expect(storage.locks.requested).toEqual(["kernel-exit"])
  })

test("a page that opens a disk has its kernel wait for the site's root", async () => {
  const storage = withBrowserStorage()
  const root = Promise.withResolvers<FakeOpfsDirectory>()
  storage.setGetDirectory(() => root.promise)
  const { fs } = openFilesystem(kernelWorker(), "opfs")
  await Bun.sleep(0)
  expect(storage.locks.requested).toEqual([])
  root.resolve(storage.opfs.handle())
  await fs.ready()
  expect(storage.locks.requested.length).toBeGreaterThan(0)
})

test("a kernel without a disk starts though the browser never names the site's root", async () => {
  const storage = withBrowserStorage()
  storage.setGetDirectory(() => new Promise(ignore))
  const { fs } = openFilesystem(kernelWorker(), "memory")
  await fs.ready()
  await fs.writeFile("/kept.txt", "kept")
})

test("a kernel whose page lets go of its exit lock before it is taken never takes it", async () => {
  const storage = withBrowserStorage()
  const root = Promise.withResolvers<FakeOpfsDirectory>()
  storage.setGetDirectory(() => root.promise)
  const worker = kernelWorker()
  worker.postMessage({
    type: "holdExitLock",
    name: "dropped",
    mountsDisk: true,
  } satisfies KernelExitLockMessage)
  worker.postMessage({ type: "releaseExitLock", name: "dropped" } satisfies KernelExitLockMessage)
  root.resolve(storage.opfs.handle())
  const { fs } = openFilesystem(worker, "memory")
  await fs.ready()
  expect(storage.locks.requested).not.toContain("dropped")
})

/** A kernel that started without a disk, whose mounts name volumes outside the catalog. */
const diskless = () =>
  kernelWorker({
    lockDisk: (workspace, spec, ...rest) =>
      lockEligibleDisk(workspace, { ...spec, backend: "opfs", catalog: false }, ...rest),
  })

test("a kernel that started without a disk opens none after a clear", async () => {
  const storage = withBrowserStorage()
  const { fs } = openFilesystem(diskless(), "memory")
  await fs.ready()
  storage.opfs.clearBucket()
  for (const attempt of ["first", "second"]) {
    const failure = await rejection(fs.mounts.mount(diskMount(attempt)))
    expect(failure).toBeInstanceOf(VfsOwnerLostError)
    expect(storage.locks.held(workspaceLockName(attempt))).toBe(false)
  }
  expectUntouched(storage)
})

test("every later mount works after the kernel's root handle turned invalid", async () => {
  const storage = withBrowserStorage()
  const { fs, losses } = openFilesystem(diskless(), "memory")
  await fs.ready()
  storage.opfs.restartProcess()
  for (const name of ["first", "second"]) {
    await fs.mounts.mount({ ...diskMount(name), at: `/${name}` })
    await fs.writeFile(`/${name}/kept.txt`, name)
  }
  expect(losses).toEqual([])
})

test("a mount works again once a lookup of the storage that failed works again", async () => {
  const storage = withBrowserStorage()
  const { id } = await createBrowserWorkspacesApi().create({ name: "retried" })
  let lookups = 0
  storage.setGetDirectory(() => {
    lookups += 1
    return Promise.reject(unknownError())
  })
  const { fs, losses } = openFilesystem(kernelWorker(), "memory")
  await fs.ready()
  expect(lookups).toBe(1)
  expect(await rejection(fs.mounts.mount(diskMount(id)))).toMatchObject({
    message: expect.stringContaining("transient"),
  })
  storage.setGetDirectory(() => Promise.resolve(storage.opfs.handle()))
  await fs.mounts.mount(diskMount(id))
  await fs.writeFile("/mnt/kept.txt", "kept")
  expect(losses).toEqual([])
})

test("a lookup that fails after a clear never lets a mount take the newer storage", async () => {
  const storage = withBrowserStorage()
  const { fs } = openFilesystem(diskless(), "memory")
  await fs.ready()
  storage.opfs.clearBucket()
  storage.setGetDirectory(() => Promise.reject(unknownError()))
  expect(await rejection(fs.mounts.mount(diskMount("late")))).not.toBeInstanceOf(VfsOwnerLostError)
  storage.setGetDirectory(() => Promise.resolve(storage.opfs.handle()))
  expect(await rejection(fs.mounts.mount(diskMount("late")))).toBeInstanceOf(VfsOwnerLostError)
  expectUntouched(storage)
})
