import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import { OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import { opfsIoError } from "../vfs/diskfs/opfs-io-errors.js"
import { storageErrorDetail } from "../vfs/diskfs/storage-availability.js"
import { MIN_RUNTIME_OPFS_HANDLES } from "../vfs/diskfs/opfs-messages.js"
import { attachOpfsIoWorkerPort, OpfsIoWorkerEngine } from "../vfs/diskfs/opfs-io-worker.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { VfsError } from "../vfs/runtime-error.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { normalizeError } from "../vfs/worker/shared-fs-helpers.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

/** A handoff budget short enough that permanent contention fails the test quickly. */
const FAST_HANDOFF_MS = 60

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed())
    await Promise.resolve()
      .then(stop)
      .catch(() => {})
})

function withBrowserStorage() {
  const storage = installFakeBrowserStorage()
  cleanup.push(() => storage.restore())
  return storage
}

// Settle through `.then`: Bun's `expect(promise).rejects` does not pump Worker replies.
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  )
}

function holdLock(locks: ReturnType<typeof withBrowserStorage>["locks"], name: string): void {
  const held = Promise.withResolvers<void>()
  void locks.request(name, {}, () => held.promise)
  cleanup.push(() => held.resolve())
}

function opfsRuntime(
  filesystem: NonNullable<Parameters<typeof createRuntime>[0]>["filesystem"],
  workspaceOwnership: NonNullable<Parameters<typeof createRuntime>[0]>["workspaceOwnership"],
  mounts?: NonNullable<Parameters<typeof createRuntime>[0]>["mounts"],
): Runtime {
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    ...(filesystem ? { filesystem } : {}),
    ...(mounts ? { mounts } : {}),
    workspaceOwnership: { handoffTimeoutMs: FAST_HANDOFF_MS, ...workspaceOwnership },
    workers: {
      fs: () => new Kernel() as unknown as Worker,
      opfsIo: () => new TestOpfsWorker().asWorker(),
    },
  })
  cleanup.push(() => runtime.dispose())
  return runtime
}

function namedRootRuntime(name: string): Runtime {
  return opfsRuntime({ storage: "opfs", name }, { onBusy: "error", reloadGraceMs: 15 })
}

function failSyncHandle(
  storage: ReturnType<typeof withBrowserStorage>,
  path: string,
  error: () => DOMException,
): void {
  storage.hooks.onOpenSyncAccessHandle = (opened) => {
    if (opened === path) throw error()
  }
}

test("a final meta InvalidStateError is EIO with the browser text, never a busy verdict", async () => {
  const storage = withBrowserStorage()
  failSyncHandle(
    storage,
    "waffle-disks/invalid-state-ws/meta",
    () => new DOMException("x-invalid-state", "InvalidStateError"),
  )
  const err = await rejection(namedRootRuntime("invalid-state-ws").filesystem.ready())
  expect(err).toBeInstanceOf(VfsErrnoError)
  expect(err).toMatchObject({ errno: Errno.EIO })
  expect(String(err)).toContain("InvalidStateError: x-invalid-state")
  expect(String(err)).toContain("waffle-disks/invalid-state-ws/meta")
})

test("meta contention that outlasts the handoff budget with the lock free is STORAGE_HANDOFF_TIMEOUT", async () => {
  const storage = withBrowserStorage()
  failSyncHandle(
    storage,
    "waffle-disks/stale-meta-ws/meta",
    () => new DOMException("held by a stale handle", "NoModificationAllowedError"),
  )
  const err = await rejection(namedRootRuntime("stale-meta-ws").filesystem.ready())
  expect(err).toBeInstanceOf(VfsError)
  expect(err).toMatchObject({
    code: "STORAGE_HANDOFF_TIMEOUT",
    detail: {
      name: "NoModificationAllowedError",
      message: "held by a stale handle",
      file: "waffle-disks/stale-meta-ws/meta",
    },
  })
})

test("only a refused workspace lock is WORKSPACE_BUSY, with and without a reload grace", async () => {
  const { locks } = withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const { id } = await workspaces.create({ name: "held-ws" })
  holdLock(locks, `waffle-diskfs-lock-${id}`)
  for (const ownership of [
    { onBusy: "error", reloadGraceMs: 0 },
    { onBusy: "error", reloadGraceMs: 30 },
  ] as const) {
    const runtime = opfsRuntime(undefined, ownership, [{ at: "/", type: "diskfs", workspace: id }])
    const err = await rejection(runtime.filesystem.ready())
    expect(err).toBeInstanceOf(VfsError)
    expect(err).toMatchObject({ code: "WORKSPACE_BUSY" })
    await runtime.dispose()
  }
  const opened = await rejection(workspaces.open(id, { writable: false }))
  expect(opened).toBeInstanceOf(VfsErrnoError)
  expect(opened).toMatchObject({ errno: Errno.EBUSY })
})

test("a kernel-internal EBUSY stays a plain errno at startup", () => {
  const handover = new VfsErrnoError(Errno.EBUSY, "Workspaces are being handed over")
  expect(normalizeError(handover, "waffle-vfs-opfs")).toBe(handover)
})

test("a verdict's detail takes its name and message only from a real browser error", () => {
  const file = "waffle-disks/detail-ws/meta"
  const contention = new DOMException("held by a stale handle", "NoModificationAllowedError")
  expect(storageErrorDetail(contention, file)).toEqual({
    name: "NoModificationAllowedError",
    message: "held by a stale handle",
    file,
  })
  const lookalike = { name: "NoModificationAllowedError", message: "not a DOMException" }
  expect(storageErrorDetail(lookalike, file)).toEqual({
    name: "Error",
    message: "[object Object]",
    file,
  })
})

test("after startup, extent contention past the budget fails PROVISION and WRITE_RUNS with EIO and detail", async () => {
  const storage = withBrowserStorage()
  const channel = new MessageChannel()
  cleanup.push(() => channel.port1.close())
  attachOpfsIoWorkerPort(channel.port2)
  const disk = await OpfsExtentDisk.open({
    port: channel.port1,
    dirName: "late-ws",
    incarnation: 1,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES,
    handoffMs: FAST_HANDOFF_MS,
  })
  // One extent slot: provisioning e2 evicts e1, so the write below reopens it.
  await disk.provisionExtent(1)
  await disk.provisionExtent(2)
  storage.hooks.onOpenSyncAccessHandle = (path) => {
    if (path.startsWith("waffle-disks/late-ws/e"))
      throw new DOMException("in use elsewhere", "NoModificationAllowedError")
  }
  const starting = await rejection(disk.provisionExtent(3))
  expect(starting).toBeInstanceOf(VfsError)
  expect(starting).toMatchObject({
    code: "STORAGE_HANDOFF_TIMEOUT",
    detail: { file: "waffle-disks/late-ws/e3" },
  })
  disk.endStartup()
  const write = await rejection(
    disk.writeBatch([{ address: { extent: 1, block: 1 }, bytes: new Uint8Array(BLOCK_SIZE) }]),
  )
  expect(write).toBeInstanceOf(VfsErrnoError)
  expect(write).toMatchObject({ errno: Errno.EIO })
  expect(String(write)).toContain("waffle-disks/late-ws/e1")
  expect(String(write)).toContain("NoModificationAllowedError: in use elsewhere")
  const provision = await rejection(disk.provisionExtent(3))
  expect(provision).toMatchObject({ errno: Errno.EIO })
  expect(String(provision)).toContain("waffle-disks/late-ws/e3")
  storage.hooks.onOpenSyncAccessHandle = undefined
  await disk.close()
})

test("catalog slot contention past its budget is EIO with detail, never a workspace verdict", async () => {
  const storage = withBrowserStorage()
  failSyncHandle(
    storage,
    "waffle-workspace-catalog/slot-0.bin",
    () => new DOMException("catalog slot held", "NoModificationAllowedError"),
  )
  const io = new OpfsIoWorkerEngine()
  const { response } = await io.handle({
    id: 1,
    incarnation: 0,
    kind: OpfsIoKind.CATALOG_WRITE,
    slot: 0,
    bytes: new ArrayBuffer(8),
    handoffMs: FAST_HANDOFF_MS,
  })
  expect(response).toMatchObject({
    ok: false,
    code: "EIO",
    detail: {
      name: "NoModificationAllowedError",
      message: "catalog slot held",
      file: "waffle-workspace-catalog/slot-0.bin",
    },
  })
  if (response.ok) return
  const error = opfsIoError(response)
  expect(error).toBeInstanceOf(VfsErrnoError)
  expect(error).toMatchObject({ errno: Errno.EIO })
  expect(String(error)).toContain("catalog slot held")
})
