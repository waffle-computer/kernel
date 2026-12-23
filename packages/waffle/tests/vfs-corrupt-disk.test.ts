import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import {
  DiskfsDriver,
  EXTENT_STATE_RECLAIMING,
  FORMAT_MAJOR_V1,
  OpfsExtentDisk,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
} from "../vfs/diskfs/index.js"
import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js"
import { runtimeOpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import {
  DEFAULT_HANDOFF_TIMEOUT_MS,
  MIN_RUNTIME_OPFS_HANDLES,
} from "../vfs/diskfs/opfs-messages.js"
import { OpfsIoWorkerEngine } from "../vfs/diskfs/opfs-io-worker.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { VfsEngine } from "../vfs/index.js"
import { UnsupportedFormatError, VfsError } from "../vfs/runtime-error.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { TestOpfsWorker, testOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)

type Storage = ReturnType<typeof withBrowserStorage>

function namedRootRuntime(name: string): Runtime {
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name },
    workspaceOwnership: { onBusy: "error" },
    workers: {
      fs: () => new Kernel() as unknown as Worker,
      opfsIo: () => new TestOpfsWorker().asWorker(),
    },
  })
  cleanup.push(() => runtime.dispose())
  return runtime
}

async function bootAndDispose(name: string): Promise<void> {
  const runtime = namedRootRuntime(name)
  await runtime.filesystem.ready()
  await runtime.dispose()
}

async function volumeDir(storage: Storage, name: string) {
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  return disks.getDirectoryHandle(name, { create: true })
}

function peekVolume(storage: Storage, name: string) {
  return storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.peekDirectory(name)
}

/** What a partial Clear site data leaves behind: an extent file, and no `meta`. */
async function strandExtents(storage: Storage, name: string): Promise<void> {
  const dir = await volumeDir(storage, name)
  dir.setFile(opfsExtentFileName(3), new Uint8Array(BLOCK_SIZE).fill(7))
}

test("extents without meta fail ready() with CORRUPT_DISK and create nothing", async () => {
  const storage = withBrowserStorage()
  await strandExtents(storage, "stranded-ws")
  const err = await rejection(namedRootRuntime("stranded-ws").filesystem.ready())
  expect(err).toBeInstanceOf(VfsError)
  expect(err).toMatchObject({ code: "CORRUPT_DISK", vfs: "waffle-vfs-opfs" })
  expect(String(err)).toContain(`has extent files but no "${DISKFS_OPFS_META}" file`)
  expect(peekVolume(storage, "stranded-ws")?.hasFile(DISKFS_OPFS_META)).toBe(false)
})

test("a corrupt superblock fails ready() with CORRUPT_DISK", async () => {
  const storage = withBrowserStorage()
  const dir = await volumeDir(storage, "garbage-ws")
  dir.setFile(DISKFS_OPFS_META, new Uint8Array(BLOCK_SIZE * 2).fill(0xaa))
  const err = await rejection(namedRootRuntime("garbage-ws").filesystem.ready())
  expect(err).toBeInstanceOf(VfsError)
  expect(err).toMatchObject({ code: "CORRUPT_DISK", vfs: "waffle-vfs-opfs" })
})

test("a reclaim that cannot remove its extent file fails, and succeeds once the file frees", async () => {
  const storage = withBrowserStorage()
  const io = new OpfsIoWorkerEngine()
  const send = async (req: Parameters<OpfsIoWorkerEngine["handle"]>[0]) =>
    (await io.handle(req)).response
  expect(
    await send({
      id: 1,
      incarnation: 1,
      kind: OpfsIoKind.OPEN,
      dirName: "reclaim-ws",
      create: true,
      readOnly: false,
      maxHandles: MIN_RUNTIME_OPFS_HANDLES,
      handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
      openToken: new ArrayBuffer(OPEN_INTENT_BYTES),
    }),
  ).toMatchObject({ ok: true })
  expect(
    await send({ id: 2, incarnation: 1, kind: OpfsIoKind.PROVISION, extent: 1 }),
  ).toMatchObject({ ok: true })
  const extentPath = "waffle-disks/reclaim-ws/e1"
  storage.hooks.onRemoveEntry = (path) => {
    if (path === extentPath) throw new DOMException("held elsewhere", "NoModificationAllowedError")
  }
  const refused = await send({ id: 3, incarnation: 1, kind: OpfsIoKind.RECLAIM_EXTENT, extent: 1 })
  expect(refused).toMatchObject({ ok: false, code: "EIO" })
  expect(peekVolume(storage, "reclaim-ws")?.hasFile(opfsExtentFileName(1))).toBe(true)
  storage.hooks.onRemoveEntry = undefined
  for (const id of [4, 5]) {
    const reclaimed = await send({ id, incarnation: 1, kind: OpfsIoKind.RECLAIM_EXTENT, extent: 1 })
    expect(reclaimed).toMatchObject({ ok: true })
  }
  expect(peekVolume(storage, "reclaim-ws")?.hasFile(opfsExtentFileName(1))).toBe(false)
  expect(
    await send({ id: 6, incarnation: 1, kind: OpfsIoKind.DETACH, stamp: false }),
  ).toMatchObject({ ok: true })
})

async function withDiskfs<T>(
  dirName: string,
  run: (driver: DiskfsDriver) => Promise<T>,
): Promise<T> {
  const owner = runtimeOpfsIoHost.owner({ opfsIo: testOpfsWorker })
  const lease = await owner.open(4)
  try {
    const disk = await OpfsExtentDisk.open({
      port: lease.opfsPort,
      dirName,
      incarnation: 1,
      create: true,
      maxHandles: lease.maxHandles,
      handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
    })
    try {
      const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
      try {
        return await run(driver)
      } finally {
        await driver.release()
      }
    } finally {
      await disk.close()
    }
  } finally {
    await owner.stop(false)
  }
}

test("a refused extent removal stays RECLAIMING and the next mount finishes it", async () => {
  const storage = withBrowserStorage()
  const dirName = "gc-reclaim-ws"
  const reclaiming = await withDiskfs(dirName, async (driver) => {
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    const root = await engine.openRoot("/")
    const file = await root.open("data.bin", { access: "write", create: true })
    await file.write(new Uint8Array(8 * BLOCK_SIZE).fill(1))
    await file.close()
    await root.sync()
    const before = new Set(driver.listExtentStates().map((record) => record.extentId))
    await root.unlink("data.bin")
    await root.sync()
    await driver.rotateFallbackSlot()
    storage.hooks.onRemoveEntry = (path) => {
      if (path.startsWith(`waffle-disks/${dirName}/e`))
        throw new DOMException("held elsewhere", "NoModificationAllowedError")
    }
    const failed = await rejection(driver.collectGarbage({ reclaimEmptyExtents: true }))
    storage.hooks.onRemoveEntry = undefined
    expect(failed).toBeInstanceOf(VfsErrnoError)
    expect(failed).toMatchObject({ errno: Errno.EIO })
    expect(String(failed)).toContain("NoModificationAllowedError: held elsewhere")
    await root.close()
    return driver
      .listExtentStates()
      .filter((record) => record.state === EXTENT_STATE_RECLAIMING && before.has(record.extentId))
      .map((record) => record.extentId)
  })
  expect(reclaiming.length).toBeGreaterThan(0)
  const volume = peekVolume(storage, dirName)!
  for (const extent of reclaiming) expect(volume.hasFile(opfsExtentFileName(extent))).toBe(true)
  await withDiskfs(dirName, async (driver) => {
    const states = new Map(driver.listExtentStates().map((record) => [record.extentId, record]))
    for (const extent of reclaiming) {
      expect(states.has(extent)).toBe(false)
      expect(volume.hasFile(opfsExtentFileName(extent))).toBe(false)
    }
  })
})

test("eraseCorrupt erases a stranded named root, and the next boot formats it fresh", async () => {
  const storage = withBrowserStorage()
  await strandExtents(storage, "erase-ws")
  await createBrowserWorkspacesApi().eraseCorrupt("erase-ws")
  expect(peekVolume(storage, "erase-ws")).toBeUndefined()
  const runtime = namedRootRuntime("erase-ws")
  await runtime.filesystem.ready()
  const volume = peekVolume(storage, "erase-ws")!
  expect(volume.hasFile(DISKFS_OPFS_META)).toBe(true)
  expect(volume.hasFile(opfsExtentFileName(3))).toBe(false)
})

test("eraseCorrupt erases a named root whose superblock is corrupt", async () => {
  const storage = withBrowserStorage()
  const dir = await volumeDir(storage, "garbage-erase-ws")
  dir.setFile(DISKFS_OPFS_META, new Uint8Array(BLOCK_SIZE * 2).fill(0xaa))
  await createBrowserWorkspacesApi().eraseCorrupt("garbage-erase-ws")
  expect(peekVolume(storage, "garbage-erase-ws")).toBeUndefined()
})

test("eraseCorrupt of a named root that was never created does nothing", async () => {
  const storage = withBrowserStorage()
  await createBrowserWorkspacesApi().eraseCorrupt("absent-ws")
  expect(peekVolume(storage, "absent-ws")).toBeUndefined()
})

test.each([
  ["NotReadableError", Errno.EIO],
  ["AbortError", Errno.EIO],
  ["QuotaExceededError", Errno.ENOSPC],
])(
  "eraseCorrupt whose first storage lookup fails with %s reports an errno",
  async (name, errno) => {
    const storage = withBrowserStorage()
    storage.setGetDirectory(() => Promise.reject(new DOMException("lookup failed", name)))
    const err = await rejection(createBrowserWorkspacesApi().eraseCorrupt("absent-ws"))
    expect(err).toBeInstanceOf(VfsErrnoError)
    expect(err).toMatchObject({ errno })
    expect(storage.locks.heldNames()).toHaveLength(0)
  },
)

test("eraseCorrupt looks the storage up again after one NotFoundError", async () => {
  const storage = withBrowserStorage()
  let lookups = 0
  storage.setGetDirectory(async () => {
    lookups++
    if (lookups === 1) throw new DOMException("missing", "NotFoundError")
    return storage.opfs.handle()
  })
  await createBrowserWorkspacesApi().eraseCorrupt("absent-ws")
  expect(lookups).toBeGreaterThan(1)
})

test("eraseCorrupt refuses a healthy volume with EINVAL", async () => {
  const storage = withBrowserStorage()
  await bootAndDispose("healthy-ws")
  const before = peekVolume(storage, "healthy-ws")!.peekFile(DISKFS_OPFS_META)
  const err = await rejection(createBrowserWorkspacesApi().eraseCorrupt("healthy-ws"))
  expect(err).toBeInstanceOf(VfsErrnoError)
  expect(err).toMatchObject({ errno: Errno.EINVAL })
  expect(peekVolume(storage, "healthy-ws")!.peekFile(DISKFS_OPFS_META)).toEqual(before!)
})

test("eraseCorrupt refuses a newer build's volume with UNSUPPORTED_FORMAT", async () => {
  const storage = withBrowserStorage()
  await bootAndDispose("future-ws")
  const volume = peekVolume(storage, "future-ws")!
  const meta = volume.peekFile(DISKFS_OPFS_META)!.slice()
  for (const offset of [0, BLOCK_SIZE]) {
    const slot = decodeSuperblockSlot(meta.subarray(offset, offset + BLOCK_SIZE))
    if (slot) meta.set(encodeSuperblockSlot({ ...slot, majorVersion: FORMAT_MAJOR_V1 + 1 }), offset)
  }
  volume.setFile(DISKFS_OPFS_META, meta)
  const err = await rejection(createBrowserWorkspacesApi().eraseCorrupt("future-ws"))
  expect(err).toBeInstanceOf(UnsupportedFormatError)
  expect(peekVolume(storage, "future-ws")!.peekFile(DISKFS_OPFS_META)).toEqual(meta)
})

test("eraseCorrupt refuses a catalog workspace with EINVAL", async () => {
  const storage = withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const { id } = await workspaces.create({ name: "catalog-ws" })
  peekVolume(storage, id)!.setFile(DISKFS_OPFS_META, new Uint8Array(BLOCK_SIZE * 2).fill(0xaa))
  const err = await rejection(workspaces.eraseCorrupt(id))
  expect(err).toBeInstanceOf(VfsErrnoError)
  expect(err).toMatchObject({ errno: Errno.EINVAL })
  expect(peekVolume(storage, id)?.hasFile(DISKFS_OPFS_META)).toBe(true)
})

test("eraseCorrupt refuses a workspace whose lock is held with EBUSY, without waiting", async () => {
  const storage = withBrowserStorage()
  await strandExtents(storage, "held-erase-ws")
  const held = Promise.withResolvers<void>()
  void storage.locks.request("waffle-diskfs-lock-held-erase-ws", {}, () => held.promise)
  cleanup.push(() => held.resolve())
  const err = await rejection(createBrowserWorkspacesApi().eraseCorrupt("held-erase-ws"))
  expect(err).toBeInstanceOf(VfsErrnoError)
  expect(err).toMatchObject({ errno: Errno.EBUSY })
  expect(peekVolume(storage, "held-erase-ws")?.hasFile(opfsExtentFileName(3))).toBe(true)
})
