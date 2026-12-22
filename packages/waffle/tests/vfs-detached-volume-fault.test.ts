import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { memoryDisks } from "../testing/memory-disks.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import type { OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import { DISKFS_OPFS_META, isDiskfsOpfsExtentName, OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { Errno } from "../vfs/errno.js"
import type { RootedFilesystem } from "../vfs/public/types.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { catalogMountHarness, diskMount, rejection } from "./fixtures/catalog-mount-harness.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { testOpfsWorker, TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

/**
 * A commit that fails in the background has no caller to tell. If the volume is then detached,
 * neither the unmount nor the last close commits again, so disposal is the last step that can
 * say the writes may be lost.
 */

const { cleanup, withBrowserStorage, memoryRuntime } = catalogMountHarness(afterEach)

const LIMIT_MS = 5_000
const OK = "ok"
const PRIOR_FAULT = "Publication faulted; reopen required for recovery"
const DISK_ERROR = "disk error"
const bytes = new TextEncoder().encode("data")

/** What `step` tells its caller, within a limit. */
function told(step: Promise<unknown>): Promise<string> {
  return Promise.race([
    step.then(
      () => OK,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    ),
    Bun.sleep(LIMIT_MS).then(() => "timed out"),
  ])
}

/** Fail the volume's next superblock flush; resolves once it has failed. */
function failNextCommit(storage: FakeBrowserStorage): Promise<void> {
  const failed = Promise.withResolvers<void>()
  storage.hooks.flush = (name) => {
    if (name !== DISKFS_OPFS_META) return
    storage.hooks.flush = undefined
    failed.resolve()
    throw new DOMException(DISK_ERROR, "InvalidStateError")
  }
  return failed.promise
}

async function lockFreed(storage: FakeBrowserStorage, id: string): Promise<boolean> {
  const deadline = performance.now() + LIMIT_MS
  while (storage.locks.held(workspaceLockName(id))) {
    if (performance.now() > deadline) return false
    await Bun.sleep(1)
  }
  return true
}

async function createVolume() {
  const storage = withBrowserStorage()
  const { id } = await createBrowserWorkspacesApi().create({ name: "detached" })
  return { storage, id }
}

/** A runtime with the volume at `/mnt`, and a root on it that keeps it open once detached. */
async function mountedRuntime() {
  const { storage, id } = await createVolume()
  const runtime = memoryRuntime()
  await runtime.filesystem.ready()
  const mount = await runtime.mounts.mount(diskMount(id))
  const root = await runtime.filesystem.root("/mnt")
  await root.sync()
  return { storage, id, runtime, mount, root }
}

/** Write and close a file without syncing it. */
async function writeFile(root: RootedFilesystem, name: string): Promise<void> {
  const file = await root.open(name, { access: "readwrite", create: true })
  expect(await told(file.write(bytes))).toBe(OK)
  expect(await told(file.close())).toBe(OK)
}

/** Write through `root`, then let the background commit of that write fault the volume. */
async function writeThenFault(storage: FakeBrowserStorage, root: RootedFilesystem): Promise<void> {
  const failed = failNextCommit(storage)
  await writeFile(root, "lost.txt")
  expect(await told(failed)).toBe(OK)
  // Wait for the fault to reach the volume; only a sync can tell when it has.
  expect(await told(root.sync())).not.toBe(OK)
}

test("disposal reports a detached volume whose earlier commit failed, still held open", async () => {
  const { storage, id, runtime, mount, root } = await mountedRuntime()
  await writeThenFault(storage, root)
  expect(await told(runtime.mounts.unmount(mount.id, { detach: true }))).toBe(OK)
  expect(await told(runtime.dispose())).toBe(`Workspace ${id}: ${PRIOR_FAULT}`)
  expect(await lockFreed(storage, id)).toBe(true)
})

test("disposal reports a detached volume whose earlier commit failed, closed before it", async () => {
  const { storage, id, runtime, mount, root } = await mountedRuntime()
  await writeThenFault(storage, root)
  expect(await told(runtime.mounts.unmount(mount.id, { detach: true }))).toBe(OK)
  expect(await told(root.close())).toBe(OK)
  // The volume is closed and another owner could take it: only the report is left.
  expect(await lockFreed(storage, id)).toBe(true)
  expect(await told(runtime.dispose())).toBe(`Workspace ${id}: ${PRIOR_FAULT}`)
})

test("disposal reports a mounted volume whose earlier commit failed once", async () => {
  const { storage, id, runtime, root } = await mountedRuntime()
  await writeThenFault(storage, root)
  expect(await told(runtime.dispose())).toBe(`Workspace ${id}: ${PRIOR_FAULT}`)
  expect(await lockFreed(storage, id)).toBe(true)
})

test("disposal of a detached volume that committed reports nothing and keeps its writes", async () => {
  const { storage, id, runtime, mount, root } = await mountedRuntime()
  await writeFile(root, "kept.txt")
  expect(await told(runtime.mounts.unmount(mount.id, { detach: true }))).toBe(OK)
  expect(await told(root.close())).toBe(OK)
  expect(await lockFreed(storage, id)).toBe(true)
  expect(await told(runtime.dispose())).toBe(OK)
  const next = await createBrowserWorkspacesApi().open(id, { writable: false })
  cleanup.push(() => next.close())
  expect((await next.filesystem.readFile("kept.txt")).bytes).toEqual(bytes)
})

test("disposal reports a detached volume that closed while it still synced another", async () => {
  const { storage, id } = await createVolume()
  const other = await createBrowserWorkspacesApi().create({ name: "other" })
  let disposing = false
  let waited = false
  /** Fails the detached volume's final commit, and holds the other's until that volume closed. */
  const beforeCommit = async (workspace: string | undefined) => {
    if (!disposing) return
    if (workspace === id) return void failNextCommit(storage)
    waited = await lockFreed(storage, id)
  }
  class OrderedOpfsWorker extends TestOpfsWorker {
    override postMessage(message: Parameters<TestOpfsWorker["postMessage"]>[0]): void {
      super.postMessage(message)
      const engine = this.engine
      if (!engine) return
      const handle = engine.handle
      let workspace: string | undefined
      engine.handle = async (request: OpfsIoRequest) => {
        if (request.kind === OpfsIoKind.OPEN) workspace = request.dirName
        if (request.kind === OpfsIoKind.PUBLISH_ROOT) await beforeCommit(workspace)
        return handle(request)
      }
    }
  }
  const Kernel = kernelWorkerClass()
  const filesystem = new SharedFilesystem({
    storage: "memory",
    opfsIo: () => new OrderedOpfsWorker().asWorker(),
    worker: () => new Kernel() as unknown as Worker,
  })
  cleanup.push(() => filesystem.dispose())
  await filesystem.ready()
  const mount = await filesystem.mounts.mount(diskMount(id))
  await filesystem.mounts.mount(diskMount(other.id, "/other"))
  const root = await filesystem.root("/mnt")
  const file = await root.open("lost.txt", { access: "readwrite", create: true })
  await filesystem.sync()
  await root.close()
  expect(await told(filesystem.mounts.unmount(mount.id, { detach: true }))).toBe(OK)
  expect(await told(file.write(bytes))).toBe(OK)
  await filesystem.writeFile("/other/kept.txt", bytes)
  disposing = true
  // Disposal closes `file`, the last reference, and has no caller for what that close reports.
  expect(await told(filesystem.dispose())).toBe(`Workspace ${id}: ${DISK_ERROR}`)
  expect(waited).toBe(true)
})

test("each volume frees its lock as it closes, and disposal names those that failed in mount order", async () => {
  const { storage, id: first } = await createVolume()
  const { id: second } = await createBrowserWorkspacesApi().create({ name: "second" })
  const runtime = memoryRuntime()
  await runtime.filesystem.ready()
  await runtime.mounts.mount(diskMount(first, "/first"))
  await runtime.mounts.mount(diskMount(second, "/second"))
  storage.hooks.write = (name) => {
    if (!isDiskfsOpfsExtentName(name)) return
    throw new DOMException("Quota exceeded", "QuotaExceededError")
  }
  // The first volume's release waits for the second's to end.
  const waiting = Promise.withResolvers<void>()
  cleanup.push(async () => waiting.resolve())
  storage.hooks.onGetFile = (path) => (path.includes(first) ? waiting.promise : undefined)
  await runtime.filesystem.writeFile("/first/lost.txt", bytes)
  await runtime.filesystem.writeFile("/second/lost.txt", bytes)
  const disposal = rejection(runtime.dispose())
  expect(await lockFreed(storage, second)).toBe(true)
  expect(storage.locks.held(workspaceLockName(first))).toBe(true)
  waiting.resolve()
  const { message } = (await disposal) as Error
  expect(message.match(/Workspace [^:]+/g)).toEqual([`Workspace ${first}`, `Workspace ${second}`])
  expect(await lockFreed(storage, first)).toBe(true)
})

test("disposal reports the final commit a guest's last close could not", async () => {
  const { storage, id } = await createVolume()
  const Kernel = kernelWorkerClass()
  const filesystem = new SharedFilesystem({
    storage: "memory",
    opfsIo: testOpfsWorker,
    worker: () => new Kernel() as unknown as Worker,
  })
  cleanup.push(() => filesystem.dispose())
  await filesystem.ready()
  const mount = await filesystem.mounts.mount(diskMount(id))
  const root = await filesystem.root("/mnt")
  await root.chmod(".", 0o777)
  const lane = filesystem.connect(filesystem.createIdentity())
  await filesystem.drain()
  const guest = new VfsGuestClient({
    laneId: lane.laneId,
    sab: lane.sab,
    doorbellPort: lane.port,
    ownerEpoch: lane.ownerEpoch,
    caller: lane.caller,
  })
  const fd = await guest.open("/mnt/lost.txt", { access: "readwrite", create: true })
  await root.sync()
  await root.close()
  expect(await told(filesystem.mounts.unmount(mount.id, { detach: true }))).toBe(OK)
  const failed = failNextCommit(storage)
  expect(await told(guest.write(fd, bytes))).toBe(OK)
  // The guest's close drops the last reference: the commit it starts fails after the reply.
  expect(await told(guest.closeFd(fd))).toBe(OK)
  expect(await told(failed)).toBe(OK)
  expect(await lockFreed(storage, id)).toBe(true)
  expect(await told(filesystem.dispose())).toBe(`Workspace ${id}: ${DISK_ERROR}`)
})

test("two mounts of one volume detached together report its failure once, with its code", async () => {
  const { storage, id, runtime, mount, root } = await mountedRuntime()
  await runtime.filesystem.mkdirp("/mnt2")
  const bind = await runtime.mounts.bind(root, "/mnt2", { readOnly: false })
  const bound = await runtime.filesystem.root("/mnt2")
  await writeThenFault(storage, root)
  const detached = await Promise.all([
    told(runtime.mounts.unmount(mount.id, { detach: true })),
    told(runtime.mounts.unmount(bind.id, { detach: true })),
  ])
  expect(detached).toEqual([OK, OK])
  expect(await told(root.close())).toBe(OK)
  expect(await told(bound.close())).toBe(OK)
  expect(await lockFreed(storage, id)).toBe(true)
  expect(await rejection(runtime.dispose())).toMatchObject({
    errno: Errno.EIO,
    message: `Workspace ${id}: ${PRIOR_FAULT}`,
  })
})

const CLOSE_FAILED = "volume close failed"

/** Two mounts of one volume whose close fails once `mayClose` settles. */
async function failingCloseMounts(mayClose: Promise<void>) {
  const Kernel = kernelWorkerClass({
    host: {
      ...memoryDisks(),
      openDisk: async () => ({
        disk: new FaultingMemoryDisk(),
        close: async () => {
          await mayClose
          throw new Error(CLOSE_FAILED)
        },
      }),
    },
  })
  const filesystem = new SharedFilesystem({
    storage: "memory",
    worker: () => new Kernel() as unknown as Worker,
  })
  cleanup.push(() => filesystem.dispose())
  await filesystem.ready()
  const { id: first } = await filesystem.mounts.mount(diskMount("failing-close"))
  const root = await filesystem.root("/mnt")
  await filesystem.mkdirp("/mnt2")
  const { id: second } = await filesystem.mounts.bind(root, "/mnt2", { readOnly: false })
  await root.close()
  return { filesystem, first, second }
}

interface UnmountRace {
  readonly name: string
  /** The unmounts that race, the one that waits for the volume to close last. */
  readonly unmounts: (
    mounts: SharedFilesystem["mounts"],
    ids: { readonly first: string; readonly second: string },
  ) => Promise<unknown>[]
  readonly told: readonly string[]
}

const GONE = "Unknown mount id"

const unmountRaces: readonly UnmountRace[] = [
  {
    name: "a detach of the other mount",
    unmounts: (mounts, { first, second }) => [
      mounts.unmount(second, { detach: true }),
      mounts.unmount(first),
    ],
    told: [OK, CLOSE_FAILED],
  },
  {
    name: "a detach of the same mount",
    unmounts: (mounts, { first, second }) => {
      const other = mounts.unmount(second)
      const waiting = mounts.unmount(first)
      return [other, mounts.unmount(first, { detach: true }), waiting]
    },
    told: [OK, GONE, CLOSE_FAILED],
  },
]

for (const { name, unmounts, told: expected } of unmountRaces) {
  test(`an unmount that waits reports a failed close once while it races ${name}`, async () => {
    const mayClose = Promise.withResolvers<void>()
    const { filesystem, ...ids } = await failingCloseMounts(mayClose.promise)
    const steps = unmounts(filesystem.mounts, ids).map(told)
    await Promise.all(steps.slice(0, -1))
    mayClose.resolve()
    expect(await Promise.all(steps)).toEqual([...expected])
    expect(await told(filesystem.dispose())).toBe(OK)
  })

  test(`a close that fails at once is told once while an unmount races ${name}`, async () => {
    const { filesystem, ...ids } = await failingCloseMounts(Promise.resolve())
    const steps = await Promise.all(unmounts(filesystem.mounts, ids).map(told))
    steps.push(await told(filesystem.dispose()))
    expect(steps.filter((step) => step.endsWith(CLOSE_FAILED))).toHaveLength(1)
  })
}

test("a failed close nobody waited for is told by disposal", async () => {
  const { filesystem, first, second } = await failingCloseMounts(Promise.resolve())
  const steps = await Promise.all([
    told(filesystem.mounts.unmount(first)),
    told(filesystem.mounts.unmount(second, { detach: true })),
  ])
  expect(steps).toEqual([OK, OK])
  expect(await told(filesystem.dispose())).toBe(`Workspace failing-close: ${CLOSE_FAILED}`)
})

test("disposal reports a detached volume's dead I/O Worker as the cause", async () => {
  const { storage, id } = await createVolume()
  const workers: TestOpfsWorker[] = []
  const Kernel = kernelWorkerClass()
  const filesystem = new SharedFilesystem({
    storage: "memory",
    opfsIo: () => {
      const worker = new TestOpfsWorker()
      workers.push(worker)
      return worker.asWorker()
    },
    worker: () => new Kernel() as unknown as Worker,
  })
  cleanup.push(() => filesystem.dispose())
  await filesystem.ready()
  const mount = await filesystem.mounts.mount(diskMount(id))
  const root = await filesystem.root("/mnt")
  const file = await root.open("lost.txt", { access: "readwrite", create: true })
  await root.sync()
  expect(await told(filesystem.mounts.unmount(mount.id, { detach: true }))).toBe(OK)
  // Unsaved, so the final commit needs the Worker that is gone.
  expect(await told(file.write(bytes))).toBe(OK)
  for (const worker of workers.filter((item) => item.holdsHandles)) worker.exit()
  // The page's report and the closed port race; either names the Worker, not a generic fault.
  expect(await rejection(filesystem.dispose())).toMatchObject({
    errno: Errno.EIO,
    message: expect.stringMatching(/^Workspace \S+: OPFS I\/O worker (failed|port closed)$/),
  })
  expect(await lockFreed(storage, id)).toBe(true)
})
