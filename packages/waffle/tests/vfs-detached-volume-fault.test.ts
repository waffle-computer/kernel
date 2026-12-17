import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import type { OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import { DISKFS_OPFS_META, OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import type { RootedFilesystem } from "../vfs/public/types.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { catalogMountHarness, diskMount } from "./fixtures/catalog-mount-harness.js"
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
  expect(await told(runtime.dispose())).toBe(PRIOR_FAULT)
  expect(await lockFreed(storage, id)).toBe(true)
})

test("disposal reports a detached volume whose earlier commit failed, closed before it", async () => {
  const { storage, id, runtime, mount, root } = await mountedRuntime()
  await writeThenFault(storage, root)
  expect(await told(runtime.mounts.unmount(mount.id, { detach: true }))).toBe(OK)
  expect(await told(root.close())).toBe(OK)
  // The volume is closed and another owner could take it: only the report is left.
  expect(await lockFreed(storage, id)).toBe(true)
  expect(await told(runtime.dispose())).toBe(PRIOR_FAULT)
})

test("disposal reports a mounted volume whose earlier commit failed once", async () => {
  const { storage, id, runtime, root } = await mountedRuntime()
  await writeThenFault(storage, root)
  expect(await told(runtime.dispose())).toBe(PRIOR_FAULT)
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
  disposing = true
  expect(await told(file.write(bytes))).toBe(OK)
  await filesystem.writeFile("/other/kept.txt", bytes)
  // Disposal closes `file`, the last reference, and has no caller for what that close reports.
  expect(await told(filesystem.dispose())).toBe(DISK_ERROR)
  expect(waited).toBe(true)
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
  expect(await told(filesystem.dispose())).toBe(DISK_ERROR)
})
