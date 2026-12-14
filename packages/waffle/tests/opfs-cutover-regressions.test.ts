import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { WorkerLifetimeType } from "../core/worker-exit-lock.js"
import { createRuntime } from "../index.js"
import { CorruptDiskError } from "../vfs/diskfs/format.js"
import { OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  WORKSPACE_CATALOG_DIR,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import { OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { decodeCatalogSlot, readCatalogRow } from "../vfs/diskfs/workspace-catalog.js"
import { diskVolumeId, workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import {
  createBrowserCatalogStorage,
  createOpfsWorkspacesApi,
} from "../vfs/public/browser-workspaces.js"
import { StorageUnavailableError, VfsError } from "../vfs/runtime-error.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => new Error("expected rejection"),
    (error: unknown) => error,
  )
}

describe("PR 2 OPFS cutover regressions: takeover, STORAGE_UNAVAILABLE, storage mode validation, and mixed mounts", () => {
  let storage: FakeBrowserStorage
  const cleanups: (() => unknown)[] = []

  beforeEach(() => {
    storage = installFakeBrowserStorage()
  })

  afterEach(async () => {
    for (const stop of cleanups.splice(0).toReversed()) {
      await Promise.resolve()
        .then(stop)
        .catch(() => {})
    }
    storage.restore()
  })

  test("active and idle OPFS requestTakeover return identical CommitReceipt fields for both catalog workspaces and named roots", async () => {
    const api = createBrowserWorkspacesApi()
    const created = await api.create({ name: "takeover-parity" })
    const Kernel = kernelWorkerClass()

    // 1. Catalog workspace: active runtime takeover vs subsequent idle OPFS takeover
    const runtime = createRuntime({
      mounts: [{ at: "/", type: "diskfs", workspace: created.id }],
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => runtime.dispose())
    await runtime.filesystem.ready()
    await runtime.filesystem.writeFileDurable("/data.txt", encoder.encode("catalog-bytes"))

    const activeCatalog = await api.requestTakeover(created.id, { timeoutMs: 2_000 })
    expect(activeCatalog.status).toBe("released")
    if (activeCatalog.status !== "released") throw new Error("expected active release")

    const idleCatalog = await api.requestTakeover(created.id, { timeoutMs: 2_000 })
    expect(idleCatalog.status).toBe("released")
    if (idleCatalog.status !== "released") throw new Error("expected idle release")

    expect(activeCatalog.lastCommit.volume).toBe(diskVolumeId(created.id))
    expect(idleCatalog.lastCommit).toEqual(activeCatalog.lastCommit)
    await runtime.dispose()

    // 2. Non-catalog named OPFS root: active runtime takeover vs subsequent idle OPFS takeover
    const namedId = "named-opfs-takeover-root"
    const namedFs = new SharedFilesystem({
      storage: "opfs",
      name: namedId,
      worker: () => new Kernel() as unknown as Worker,
      opfsIo: testOpfsWorker,
    })
    cleanups.push(() => namedFs.dispose())
    await namedFs.ready()
    await namedFs.writeFileDurable("/named.txt", encoder.encode("named-bytes"))

    const activeNamed = await api.requestTakeover(namedId, { timeoutMs: 2_000 })
    expect(activeNamed.status).toBe("released")
    if (activeNamed.status !== "released") throw new Error("expected active named release")

    const idleNamed = await api.requestTakeover(namedId, { timeoutMs: 2_000 })
    expect(idleNamed.status).toBe("released")
    if (idleNamed.status !== "released") throw new Error("expected idle named release")

    expect(activeNamed.lastCommit.volume).toBe(diskVolumeId(namedId))
    expect(idleNamed.lastCommit).toEqual(activeNamed.lastCommit)
    await namedFs.dispose()
  })

  test("orphaned OPFS I/O worker holding meta SAH makes remove refuse EBUSY without tombstoning the catalog", async () => {
    const api = createBrowserWorkspacesApi()
    const created = await api.create({ name: "orphaned-meta" })
    // Simulate a dead kernel whose orphaned OPFS I/O worker still holds the physical `meta` SAH
    // even though the workspace Web Lock was released when the kernel died.
    const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: false })
    const volDir = await disks.getDirectoryHandle(created.id, { create: false })
    const metaFh = await volDir.getFileHandle(DISKFS_OPFS_META, { create: false })
    const orphanHandle = await metaFh.createSyncAccessHandle()
    cleanups.push(() => orphanHandle.close())

    // Shrink the test handoff timeout by immediately releasing only after remove fails EBUSY.
    // Even if remove retries briefly, holding `meta` across the handoff window must refuse EBUSY
    // and leave the catalog row `"active"` with storage intact.
    const origSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) =>
      origSetTimeout(fn, Math.min(ms ?? 0, 1), ...args)) as typeof setTimeout
    let err: unknown
    try {
      err = await rejection(api.remove(created.id))
    } finally {
      globalThis.setTimeout = origSetTimeout
    }
    expect(err).toBeInstanceOf(VfsErrnoError)
    expect((err as VfsErrnoError).errno).toBe(Errno.EBUSY)
    expect((await readCatalogRow(created.id))?.state).toBe("active")
    expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory(created.id)).toBe(true)

    // Once the orphaned handle closes, removal succeeds cleanly!
    orphanHandle.close()
    expect(await api.remove(created.id)).toEqual({ status: "deleted" })
  })

  test("STORAGE_UNAVAILABLE propagates end-to-end across denied locks, missing SAH, denied OPFS, and escapes requestTakeover; retry on memory succeeds touching zero OPFS/locks", async () => {
    const api = createBrowserWorkspacesApi()
    const created = await api.create({ name: "denied-target" })

    // 1. Denied Web Locks -> StorageUnavailableError on create, remove, and requestTakeover
    const origRequest = storage.locks.request.bind(storage.locks)
    storage.locks.request = () =>
      Promise.reject(new DOMException("Web Locks denied in sandboxed iframe", "SecurityError"))
    expect(await rejection(api.create({ name: "no-locks" }))).toBeInstanceOf(
      StorageUnavailableError,
    )
    expect(await rejection(api.remove(created.id))).toBeInstanceOf(StorageUnavailableError)
    // Must escape requestTakeover instead of collapsing to { status: "busy", reason: "unresponsive" }!
    expect(await rejection(api.requestTakeover(created.id))).toBeInstanceOf(StorageUnavailableError)
    storage.locks.request = origRequest

    // 2. Denied OPFS getDirectory -> StorageUnavailableError on workspaces & runtime startup
    storage.setGetDirectory(() =>
      Promise.reject(new DOMException("OPFS unavailable in private mode", "SecurityError")),
    )
    expect(await rejection(api.list())).toBeInstanceOf(StorageUnavailableError)
    const Kernel = kernelWorkerClass()
    const failedOpfs = createRuntime({
      filesystem: { storage: "opfs", name: "denied-opfs-root" },
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => failedOpfs.dispose())
    const opfsErr = await rejection(failedOpfs.filesystem.ready())
    expect(opfsErr).toBeInstanceOf(StorageUnavailableError)
    expect((opfsErr as StorageUnavailableError).code).toBe("STORAGE_UNAVAILABLE")
    await failedOpfs.dispose()

    // 3. Fallback retry with storage: "memory" succeeds and touches ZERO OPFS or workspace locks!
    const locksBefore = storage.locks.requested.length
    const handlesBefore = storage.openedSyncHandles.length
    const memoryRuntime = createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: () => new Kernel() as unknown as Worker },
    })
    cleanups.push(() => memoryRuntime.dispose())
    await memoryRuntime.filesystem.ready()
    await memoryRuntime.filesystem.writeFile("/ok.txt", "fallback")
    expect(await memoryRuntime.filesystem.readText("/ok.txt")).toBe("fallback")
    expect(storage.locks.requested.slice(locksBefore)).toEqual([])
    expect(storage.openedSyncHandles.slice(handlesBefore)).toEqual([])
    await memoryRuntime.dispose()

    // 4. Missing createSyncAccessHandle in worker -> StorageUnavailableError
    storage.setGetDirectory(undefined)
    const origGetFile = storage.opfs.getFileHandle.bind(storage.opfs)
    const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
    const noSahDir = await disks.getDirectoryHandle("no-sah-ws", { create: true })
    noSahDir.getFileHandle = async () =>
      ({ kind: "file" as const, getFile: async () => new Blob() }) as never
    const noSahFs = new SharedFilesystem({
      storage: "opfs",
      name: "no-sah-ws",
      worker: () => new Kernel() as unknown as Worker,
      opfsIo: testOpfsWorker,
    })
    cleanups.push(() => noSahFs.dispose())
    expect(await rejection(noSahFs.ready())).toBeInstanceOf(StorageUnavailableError)
    await noSahFs.dispose()
    storage.opfs.getFileHandle = origGetFile

    // 5. Permission denial before attach (`WorkerLifetimeReply.denied`) -> OpfsMessage.UNAVAILABLE
    //    AND preserved as StorageUnavailableError through grant() AND public runtime startup!
    const makeDeniedWorker = () => {
      const deniedWorker = new EventTarget() as EventTarget & {
        postMessage(msg: { type?: string; arm?: { exit: string } }): void
        terminate(): void
      }
      deniedWorker.postMessage = (msg) => {
        if (msg.type === WorkerLifetimeType.HOLD && msg.arm) {
          queueMicrotask(() => {
            deniedWorker.dispatchEvent(
              new MessageEvent("message", {
                data: { type: WorkerLifetimeType.REPORT, name: msg.arm!.exit, denied: true },
              }),
            )
          })
        }
      }
      deniedWorker.terminate = () => {}
      return deniedWorker as unknown as Worker
    }
    const host = new OpfsIoHost()
    const owner = host.owner({
      opfsIo: makeDeniedWorker,
      locks: storage.locks as unknown as LockManager,
    })
    const [staged] = owner.prepare([
      { at: "/", type: "diskfs", workspace: "denied-attach", backend: "opfs" },
    ])
    const received = Promise.withResolvers<unknown>()
    staged!.opfs!.opfsControl.onmessage = (e) => received.resolve(e.data)
    expect(await received.promise).toBe(OpfsMessage.UNAVAILABLE)
    // Even after worker exit removes the lease from active map, grant() preserves StorageUnavailableError!
    expect(await rejection(owner.grant(staged!.opfs!.leaseId))).toBeInstanceOf(
      StorageUnavailableError,
    )
    await owner.stop(false)

    // Public startup with a denied pre-attach OPFS worker surfaces VfsError("STORAGE_UNAVAILABLE")
    const deniedKernel = createRuntime({
      filesystem: { storage: "opfs", name: "denied-public-startup" },
      workers: {
        fs: () => new Kernel() as unknown as Worker,
        opfsIo: () => {
          const w = testOpfsWorker()
          const origPost = w.postMessage.bind(w)
          w.postMessage = (msg: unknown) => {
            if (
              msg &&
              typeof msg === "object" &&
              (msg as { type?: string }).type === OpfsMessage.ATTACH
            ) {
              const port = (msg as { port: MessagePort }).port
              port.onmessage = (ev: MessageEvent<{ id: number }>) => {
                port.postMessage({
                  id: ev.data.id,
                  ok: false,
                  code: "STORAGE_UNAVAILABLE",
                  message: "Web Locks denied before attach",
                })
              }
              return
            }
            origPost(msg)
          }
          return w
        },
      },
    })
    cleanups.push(() => deniedKernel.dispose())
    const startupErr = await rejection(deniedKernel.filesystem.ready())
    expect(startupErr).toBeInstanceOf(VfsError)
    expect((startupErr as VfsError).code).toBe("STORAGE_UNAVAILABLE")
    await deniedKernel.dispose()
  })

  test("P1 #4 & P1 #7: active workspace with torn/zero meta fails closed on remove; idle removal succeeds at minimum budget = 2", async () => {
    // P1 #4: active workspace with 42-byte torn meta or all-zero meta refuses removal with CorruptDiskError
    const api = createOpfsWorkspacesApi()
    const tornWs = await api.create({ name: "active-torn-meta" })
    const tornDir = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(tornWs.id)!
    tornDir.setFile(DISKFS_OPFS_META, new Uint8Array(42).fill(0xab))
    expect(await rejection(api.remove(tornWs.id))).toBeInstanceOf(CorruptDiskError)
    expect((await readCatalogRow(tornWs.id))?.state).toBe("active")
    expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory(tornWs.id)).toBe(true)

    const zeroWs = await api.create({ name: "active-zero-meta" })
    const zeroDir = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(zeroWs.id)!
    zeroDir.setFile(DISKFS_OPFS_META, new Uint8Array(8192))
    expect(await rejection(api.remove(zeroWs.id))).toBeInstanceOf(CorruptDiskError)
    expect((await readCatalogRow(zeroWs.id))?.state).toBe("active")
    expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory(zeroWs.id)).toBe(true)

    // P1 #7: create -> open -> write -> close -> remove succeeds at minimum budget = 2!
    const minHost = new OpfsIoHost(2)
    const minApi = createOpfsWorkspacesApi({
      opfsHost: minHost,
      opfsSource: { opfsIo: testOpfsWorker },
    })
    const ws = await minApi.create({ name: "budget-two" })
    const session = await minApi.open(ws.id)
    const f = await session.filesystem.open("file.txt", {
      access: "write",
      create: true,
      truncate: true,
    })
    await f.write(encoder.encode("min-budget"))
    await f.close()
    await session.close()
    expect(await minApi.remove(ws.id)).toEqual({ status: "deleted" })
    expect(minHost.reservedHandles).toBe(0)
    expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory(ws.id)).toBe(false)
  })

  test("contradictory storage/mount settings and removed storage modes fail INVALID_VFS_SETTINGS; rootMachineId follows / only", async () => {
    const Kernel = kernelWorkerClass()
    const makeFs = (options: Record<string, unknown>) =>
      new SharedFilesystem({
        ...(options as object),
        worker: () => new Kernel() as unknown as Worker,
        opfsIo: testOpfsWorker,
      })

    for (const bad of [
      { storage: "indexeddb" },
      { storage: "auto" },
      { storage: "sqlite" },
      { storage: "memory", mounts: [{ at: "/", type: "diskfs", workspace: "ws" }] },
      {
        storage: "memory",
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/data", type: "diskfs", workspace: "ws", createMountPoint: true },
        ],
      },
      { storage: "opfs", mounts: [{ at: "/", type: "tmpfs" }] },
    ]) {
      expect(() => makeFs(bad)).toThrow(VfsError)
      try {
        makeFs(bad)
      } catch (err) {
        expect((err as VfsError).code).toBe("INVALID_VFS_SETTINGS")
      }
    }

    // rootMachineId is tied strictly to `/` mount (tmpfs `/` + diskfs child mount keeps ephemeral machine-id)
    const api = createBrowserWorkspacesApi()
    const child = await api.create({ name: "child-disk" })
    const mixed = createRuntime({
      mounts: [
        { at: "/", type: "tmpfs", rootMode: 0o755 },
        { at: "/data", type: "diskfs", workspace: child.id, createMountPoint: true },
      ],
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => mixed.dispose())
    await mixed.filesystem.ready()
    expect(mixed.filesystem.vfs.storage).toBe("opfs")
    expect(mixed.filesystem.machineId).toMatch(/^[0-9a-f]{32}$/)
    await mixed.filesystem.writeFileDurable("/data/hello.txt", encoder.encode("mixed-opfs"))
    await mixed.dispose()

    // OPFS `/` and normalized `//` roots get no generated machine-id
    const opfsRoot = createRuntime({
      filesystem: { storage: "opfs", name: "root-no-machine-id" },
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => opfsRoot.dispose())
    await opfsRoot.filesystem.ready()
    expect(opfsRoot.filesystem.machineId).toBeUndefined()
    await opfsRoot.dispose()

    const doubleSlashRoot = createRuntime({
      mounts: [{ at: "//", type: "diskfs", workspace: child.id }],
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => doubleSlashRoot.dispose())
    await doubleSlashRoot.filesystem.ready()
    expect(doubleSlashRoot.filesystem.machineId).toBeUndefined()
    await doubleSlashRoot.dispose()

    // Verify dynamic mounting of the same OPFS catalog workspace on a memory runtime
    const dynamic = createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => dynamic.dispose())
    await dynamic.filesystem.ready()
    const mounted = await dynamic.mounts.mount({
      at: "/project",
      type: "diskfs",
      workspace: child.id,
      createMountPoint: true,
    })
    expect(mounted.volume).toBe(diskVolumeId(child.id))
    expect(decoder.decode((await dynamic.filesystem.readFile("/project/hello.txt"))!)).toBe(
      "mixed-opfs",
    )
    expect(storage.locks.held(workspaceLockName(child.id))).toBe(true)
    await dynamic.mounts.unmount(mounted.id)
    expect(storage.locks.held(workspaceLockName(child.id))).toBe(false)
    await dynamic.dispose()
  })

  test("R2 P0 #1: runtime diskfs mount completes incomplete (active, draft) publication or refuses on quota failure", async () => {
    const Kernel = kernelWorkerClass()
    const baseStorage = createBrowserCatalogStorage()
    let failWrites = false
    let halfPublishedId: string | undefined
    const guardedApi = createOpfsWorkspacesApi({
      catalogStorage: {
        readSlots: () => baseStorage.readSlots(),
        retirePending: () => baseStorage.retirePending?.() ?? Promise.resolve(),
        withCatalogLock: (body) => baseStorage.withCatalogLock(body),
        withWriter: (run) =>
          baseStorage.withWriter((writer) =>
            run({
              flushSlot: (slot, bytes) => writer.flushSlot(slot, bytes),
              writeSlot: (slot, bytes) => {
                if (failWrites) {
                  return Promise.reject(new DOMException("Quota exceeded", "QuotaExceededError"))
                }
                return writer.writeSlot(slot, bytes)
              },
            }),
          ),
      },
      onDraftStage: (stage, id) => {
        if (stage === "between-publish-slots") {
          halfPublishedId = id
          failWrites = true
        }
      },
    })
    expect(await rejection(guardedApi.create({ name: "mount-half-published" }))).toMatchObject({
      errno: Errno.ENOSPC,
    })
    const id = halfPublishedId!
    expect(id).toBeDefined()

    // While catalog slot writes fail with QuotaExceededError, runtime mount MUST refuse!
    const catDir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
    const origGetFileHandle = catDir.getFileHandle.bind(catDir)
    let blockCatalogSync = true
    catDir.getFileHandle = async (name: string, options?: { create?: boolean }) => {
      const fh = await origGetFileHandle(name, options)
      if (!blockCatalogSync) return fh
      const origSync = fh.createSyncAccessHandle.bind(fh)
      return {
        ...fh,
        getFile: () => fh.getFile(),
        createSyncAccessHandle: async () => {
          const handle = await origSync()
          return {
            ...handle,
            getSize: () => handle.getSize(),
            read: (buf: Uint8Array, opts?: { at?: number }) => handle.read(buf, opts),
            truncate: (size: number) => handle.truncate(size),
            flush: () => handle.flush(),
            close: () => handle.close(),
            write: () => {
              throw new DOMException("Quota exceeded", "QuotaExceededError")
            },
          }
        },
      } as typeof fh
    }
    const blockedRt = createRuntime({
      mounts: [
        { at: "/", type: "tmpfs", rootMode: 0o755 },
        { at: "/data", type: "diskfs", workspace: id, createMountPoint: true },
      ],
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => blockedRt.dispose())
    const mountErr = await rejection(blockedRt.filesystem.ready())
    expect(mountErr).toBeInstanceOf(Error)
    expect(storage.locks.held(workspaceLockName(id))).toBe(false)
    await blockedRt.dispose()

    // Once quota clears, mounting via runtime recovers (active, draft) -> (active, active) under
    // the workspace lock BEFORE allowing writes, so flipping 1 CRC byte leaves the workspace intact!
    blockCatalogSync = false
    catDir.getFileHandle = origGetFileHandle
    const rt = createRuntime({
      mounts: [
        { at: "/", type: "tmpfs", rootMode: 0o755 },
        { at: "/data", type: "diskfs", workspace: id, createMountPoint: true },
      ],
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => rt.dispose())
    await rt.filesystem.ready()
    await rt.filesystem.writeFileDurable("/data/mounted.txt", encoder.encode("mounted-safe"))
    await rt.dispose()

    const s0 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(0))!)
    const s1 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(1))!)
    expect(s0.kind).toBe("valid")
    expect(s1.kind).toBe("valid")
    if (s0.kind === "valid" && s1.kind === "valid") {
      expect(s0.rows.get(id)?.state).toBe("active")
      expect(s1.rows.get(id)?.state).toBe("active")
      const winSlot: 0 | 1 = s0.seq > s1.seq ? 0 : 1
      const bad = catDir.peekFile(workspaceCatalogSlotName(winSlot))!.slice()
      bad[bad.byteLength - 1]! ^= 0xff
      catDir.setFile(workspaceCatalogSlotName(winSlot), bad)
    }

    const freshApi = createBrowserWorkspacesApi()
    expect((await freshApi.list()).some((w) => w.id === id)).toBe(true)
    const reopened = await freshApi.open(id, { writable: false })
    expect(decoder.decode((await reopened.filesystem.readFile("mounted.txt")).bytes)).toBe(
      "mounted-safe",
    )
    await reopened.close()
  })

  test("R3 P0 #1: runtime diskfs mount refuses writable mount on failed 2nd-slot flush (visible active/active) and flushes both slots once cleared", async () => {
    const Kernel = kernelWorkerClass()
    let halfId: string | undefined
    let secondSlot: 0 | 1 | undefined
    let failSecondFlush = false
    const flushedSlots: string[] = []

    const api = createOpfsWorkspacesApi({
      onDraftStage: (stage, id) => {
        if (stage !== "between-publish-slots") return
        halfId = id
        const catDir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
        const d0 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(0))!)
        secondSlot = d0.kind === "valid" && d0.rows.get(id)?.state === "draft" ? 0 : 1
        const targetFile = workspaceCatalogSlotName(secondSlot)
        const origGetFileHandle = catDir.getFileHandle.bind(catDir)
        failSecondFlush = true
        catDir.getFileHandle = async (name: string, options?: { create?: boolean }) => {
          const fh = await origGetFileHandle(name, options)
          if (name !== targetFile) return fh
          const origSync = fh.createSyncAccessHandle.bind(fh)
          return {
            ...fh,
            getFile: () => fh.getFile(),
            createSyncAccessHandle: async () => {
              const handle = await origSync()
              return {
                ...handle,
                getSize: () => handle.getSize(),
                read: (buf: Uint8Array, opts?: { at?: number }) => handle.read(buf, opts),
                write: (buf: Uint8Array, opts?: { at?: number }) => handle.write(buf, opts),
                truncate: (size: number) => handle.truncate(size),
                close: () => handle.close(),
                flush: () => {
                  if (failSecondFlush) {
                    throw new DOMException("Quota exceeded", "QuotaExceededError")
                  }
                  flushedSlots.push(name)
                  handle.flush()
                },
              }
            },
          } as typeof fh
        }
      },
    })

    // 2nd slot write succeeds visibly (so BOTH slots visibly say active), while flush() fails ENOSPC!
    expect(await rejection(api.create({ name: "r3-mount-unflushed" }))).toMatchObject({
      errno: Errno.ENOSPC,
    })
    const id = halfId!
    const catDir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
    const v0 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(0))!)
    const v1 = decodeCatalogSlot(catDir.peekFile(workspaceCatalogSlotName(1))!)
    expect(v0.kind === "valid" && v0.rows.get(id)?.state).toBe("active")
    expect(v1.kind === "valid" && v1.rows.get(id)?.state).toBe("active")

    // While 2nd slot flush still fails, runtime writable mount MUST refuse!
    const blockedRt = createRuntime({
      mounts: [
        { at: "/", type: "tmpfs", rootMode: 0o755 },
        { at: "/data", type: "diskfs", workspace: id, createMountPoint: true },
      ],
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => blockedRt.dispose())
    expect(await rejection(blockedRt.filesystem.ready())).toBeInstanceOf(Error)
    expect(storage.locks.held(workspaceLockName(id))).toBe(false)
    await blockedRt.dispose()

    // Clear flush failure -> runtime writable mount flushes the 2nd slot BEFORE granting writes!
    failSecondFlush = false
    flushedSlots.length = 0
    const rt = createRuntime({
      mounts: [
        { at: "/", type: "tmpfs", rootMode: 0o755 },
        { at: "/data", type: "diskfs", workspace: id, createMountPoint: true },
      ],
      workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
    })
    cleanups.push(() => rt.dispose())
    await rt.filesystem.ready()
    expect(flushedSlots).toContain(workspaceCatalogSlotName(secondSlot!))
    await rt.filesystem.writeFileDurable("/data/r3-mounted.txt", encoder.encode("r3-durable"))
    await rt.dispose()
  })
})
