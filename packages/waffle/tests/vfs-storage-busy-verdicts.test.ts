import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import { OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import { opfsIoError } from "../vfs/diskfs/opfs-io-errors.js"
import { MIN_RUNTIME_OPFS_HANDLES } from "../vfs/diskfs/opfs-messages.js"
import { OpfsIoWorkerEngine, type OpfsHandoffWindows } from "../vfs/diskfs/opfs-io-worker.js"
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

const FAST_HANDOFF: OpfsHandoffWindows = { metaMs: 60, extentMs: 60 }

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
    workspaceOwnership,
    workers: {
      fs: () => new Kernel() as unknown as Worker,
      opfsIo: () => new TestOpfsWorker(FAST_HANDOFF).asWorker(),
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

test("meta contention that outlasts the handoff window with the lock free is STORAGE_HANDOFF_TIMEOUT", async () => {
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

test("extent contention after the handoff window fails PROVISION and WRITE_RUNS with EIO and detail", async () => {
  const storage = withBrowserStorage()
  const io = new OpfsIoWorkerEngine(undefined, { metaMs: 60, extentMs: 0 })
  const send = async (req: Parameters<OpfsIoWorkerEngine["handle"]>[0]) =>
    (await io.handle(req)).response
  expect(
    await send({
      id: 1,
      incarnation: 1,
      kind: OpfsIoKind.OPEN,
      dirName: "late-ws",
      create: true,
      readOnly: false,
      maxHandles: MIN_RUNTIME_OPFS_HANDLES,
    }),
  ).toMatchObject({ ok: true })
  // One extent slot: provisioning e2 evicts e1, so the write below reopens it.
  for (const [id, extent] of [
    [2, 1],
    [3, 2],
  ] as const)
    expect(await send({ id, incarnation: 1, kind: OpfsIoKind.PROVISION, extent })).toMatchObject({
      ok: true,
    })
  storage.hooks.onOpenSyncAccessHandle = (path) => {
    if (path.startsWith("waffle-disks/late-ws/e"))
      throw new DOMException("in use elsewhere", "NoModificationAllowedError")
  }
  const write = await send({
    id: 4,
    incarnation: 1,
    kind: OpfsIoKind.WRITE_RUNS,
    runs: [{ extent: 1, startBlock: 1, bytes: new ArrayBuffer(BLOCK_SIZE) }],
  })
  expect(write).toMatchObject({
    ok: false,
    code: "EIO",
    detail: {
      name: "NoModificationAllowedError",
      message: "in use elsewhere",
      file: "waffle-disks/late-ws/e1",
    },
  })
  const provision = await send({ id: 5, incarnation: 1, kind: OpfsIoKind.PROVISION, extent: 3 })
  expect(provision).toMatchObject({
    ok: false,
    code: "EIO",
    detail: { file: "waffle-disks/late-ws/e3" },
  })
  storage.hooks.onOpenSyncAccessHandle = undefined
  expect(await send({ id: 6, incarnation: 1, kind: OpfsIoKind.CLOSE })).toMatchObject({ ok: true })
})

test("catalog slot contention past its window is EIO with detail, never a workspace verdict", async () => {
  const storage = withBrowserStorage()
  failSyncHandle(
    storage,
    "waffle-workspace-catalog/slot-0.bin",
    () => new DOMException("catalog slot held", "NoModificationAllowedError"),
  )
  const io = new OpfsIoWorkerEngine(undefined, FAST_HANDOFF)
  const { response } = await io.handle({
    id: 1,
    incarnation: 0,
    kind: OpfsIoKind.CATALOG_WRITE,
    slot: 0,
    bytes: new ArrayBuffer(8),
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
