import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import type { ExtentDisk } from "../vfs/diskfs/disk.js"
import {
  CorruptDiskError,
  DiskfsDriver,
  FORMAT_MAJOR_V1,
  FaultingMemoryDisk,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
  unpackPbn,
} from "../vfs/diskfs/index.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  STORAGE_ROOT_MARK,
  WORKSPACE_CATALOG_DIR,
  opfsExtentFileName,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import { OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { bootstrapDiskfsVolume } from "../vfs/diskfs/public-ops.js"
import { WORKSPACE_CATALOG_LOCK_NAME } from "../vfs/diskfs/workspace-catalog.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { createOpfsWorkspacesApi } from "../vfs/public/browser-workspaces.js"
import { createWorkspacesApi } from "../vfs/public/workspaces.js"
import { OPFS_VFS, StorageUnavailableError, VfsError } from "../vfs/runtime-error.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import {
  CLEARS,
  clearAfterFirstRemoval,
  holdFile,
  type ClearSite,
} from "./fixtures/cleared-origin.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

/** A handoff budget short enough that permanent contention fails the test quickly. */
const FAST_HANDOFF_MS = 60

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)

type Storage = ReturnType<typeof withBrowserStorage>

const opfsIo = () => new TestOpfsWorker().asWorker()

function namedRootRuntime(name: string): Runtime {
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name },
    workspaceOwnership: { onBusy: "error", handoffTimeoutMs: FAST_HANDOFF_MS },
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo },
  })
  cleanup.push(() => runtime.dispose())
  return runtime
}

function eraseCorrupt(name: string): Promise<void> {
  return createOpfsWorkspacesApi({
    opfsSource: { opfsIo },
    opfsHost: new OpfsIoHost(undefined, undefined, FAST_HANDOFF_MS),
  }).eraseCorrupt(name)
}

async function bootAndDispose(name: string): Promise<void> {
  const runtime = namedRootRuntime(name)
  await runtime.filesystem.ready()
  await runtime.dispose()
}

function volume(storage: Storage, name: string) {
  const dir = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.peekDirectory(name)
  if (!dir) throw new Error(`No volume ${name}`)
  return dir
}

async function snapshot(storage: Storage, name: string): Promise<Map<string, Uint8Array>> {
  const dir = volume(storage, name)
  const files = new Map<string, Uint8Array>()
  for await (const { name: file } of dir.values()) files.set(file, dir.peekFile(file)!)
  return files
}

/** The extent file holding the active root record, which every mount reads first. */
function rootExtentFile(storage: Storage, name: string): string {
  const meta = volume(storage, name).peekFile(DISKFS_OPFS_META)!
  const slots = [0, BLOCK_SIZE].map((at) =>
    decodeSuperblockSlot(meta.subarray(at, at + BLOCK_SIZE)),
  )
  const active = slots
    .filter((slot) => slot !== undefined)
    .toSorted((a, b) => Number(b.commitSequence - a.commitSequence))[0]!
  return opfsExtentFileName(unpackPbn(active.rootRef.pbn).extent)
}

function failRootExtentOpen(storage: Storage, name: string, error: () => DOMException): void {
  const path = `${DISKFS_OPFS_ROOT}/${name}/${rootExtentFile(storage, name)}`
  storage.hooks.onOpenSyncAccessHandle = (opened) => {
    if (opened === path) throw error()
  }
}

function upgradeToNewerFormat(storage: Storage, name: string): void {
  const dir = volume(storage, name)
  const meta = dir.peekFile(DISKFS_OPFS_META)!
  for (const at of [0, BLOCK_SIZE]) {
    const slot = decodeSuperblockSlot(meta.subarray(at, at + BLOCK_SIZE))
    if (slot) meta.set(encodeSuperblockSlot({ ...slot, majorVersion: FORMAT_MAJOR_V1 + 1 }), at)
  }
  dir.setFile(DISKFS_OPFS_META, meta)
}

const contended = () => new DOMException("held by a stale handle", "NoModificationAllowedError")
const invalidState = () => new DOMException("x-invalid-state", "InvalidStateError")

test.each([
  ["a contended root extent is STORAGE_HANDOFF_TIMEOUT", contended, "STORAGE_HANDOFF_TIMEOUT"],
  ["an InvalidStateError on the root extent is EIO", invalidState, undefined],
] as const)("%s at startup and for eraseCorrupt, never CORRUPT_DISK", async (_, error, code) => {
  const storage = withBrowserStorage()
  const name = code ? "contended-root-ws" : "invalid-root-ws"
  await bootAndDispose(name)
  const before = await snapshot(storage, name)
  failRootExtentOpen(storage, name, error)
  for (const refused of [
    await rejection(namedRootRuntime(name).filesystem.ready()),
    await rejection(eraseCorrupt(name)),
  ]) {
    if (code) {
      expect(refused).toBeInstanceOf(VfsError)
      expect(refused).toMatchObject({ code })
      continue
    }
    expect(refused).not.toBeInstanceOf(VfsError)
    expect(refused).toMatchObject({ errno: Errno.EIO })
    expect(String(refused)).toContain("InvalidStateError: x-invalid-state")
  }
  expect(await snapshot(storage, name)).toEqual(before)
})

test("eraseCorrupt never erases a newer build's volume, even when its root extent is held", async () => {
  const storage = withBrowserStorage()
  await bootAndDispose("future-held-ws")
  upgradeToNewerFormat(storage, "future-held-ws")
  const before = await snapshot(storage, "future-held-ws")
  failRootExtentOpen(storage, "future-held-ws", contended)
  const held = await rejection(eraseCorrupt("future-held-ws"))
  expect(held).toMatchObject({ code: "STORAGE_HANDOFF_TIMEOUT" })
  storage.hooks.onOpenSyncAccessHandle = undefined
  const unsupported = await rejection(eraseCorrupt("future-held-ws"))
  expect(unsupported).toMatchObject({ code: "UNSUPPORTED_FORMAT" })
  expect(await snapshot(storage, "future-held-ws")).toEqual(before)
})

/** Which storage a page makes after a clear. An older build has no suffix, so it reuses the path. */
const REMADE = [
  { by: "this build", suffix: "-remade" },
  { by: "an older build", suffix: "" },
]

const ERASED_ACROSS_CLEARS = CLEARS.flatMap(([engine, clear]) =>
  REMADE.map((remade) => ({ engine, clear, ...remade })),
)

/**
 * Clear the site and put `files` as volume `name` in storage with `suffix`, as a page does that cannot
 * see this one's locks.
 */
function clearAndRemake(
  storage: Storage,
  clear: ClearSite,
  suffix: string,
  name: string,
  files: ReadonlyMap<string, Uint8Array>,
): void {
  clear(storage.opfs)
  storage.opfs.addDirectory(`${DISKFS_OPFS_ROOT}${suffix}`)
  const disks = storage.opfs.peekDirectory(`${DISKFS_OPFS_ROOT}${suffix}`)!
  if (suffix) disks.setFile(STORAGE_ROOT_MARK, new Uint8Array(0))
  disks.addDirectory(name)
  for (const [file, bytes] of files) disks.peekDirectory(name)!.setFile(file, bytes)
}

/**
 * Erase a damaged volume up to the end of its open. Answers how to let the page go on, and how to
 * clear the site and put a healthy volume of that name in storage with `suffix`.
 */
async function eraseUntilVerdict(name: string, clear: ClearSite, suffix: string) {
  const storage = withBrowserStorage()
  await bootAndDispose(name)
  const healthy = await snapshot(storage, name)
  await volume(storage, name).removeEntry(rootExtentFile(storage, name))
  const worker = new TestOpfsWorker()
  worker.delayExit = true
  cleanup.push(() => worker.exit())
  const erasing = rejection(
    createOpfsWorkspacesApi({ opfsSource: { opfsIo: () => worker.asWorker() } }).eraseCorrupt(name),
  )
  await worker.stopping.promise

  const remake = () => clearAndRemake(storage, clear, suffix, name, healthy)
  const expectRefused = async () => {
    const failure = await erasing
    const disks = storage.opfs.peekDirectory(`${DISKFS_OPFS_ROOT}${suffix}`)
    const kept = disks?.peekDirectory(name)
    for (const [file, bytes] of healthy) expect(kept?.peekFile(file)).toEqual(bytes)
    expect(failure).toBeInstanceOf(VfsOwnerLostError)
    expect(storage.opfs.originBroken).toBe(false)
  }
  return { storage, goOn: () => worker.exit(), remake, expectRefused }
}

test.each(ERASED_ACROSS_CLEARS)(
  "eraseCorrupt keeps a volume that $by made after a clear in $engine, before the first deletion",
  async ({ clear, suffix }) => {
    const { goOn, remake, expectRefused } = await eraseUntilVerdict(
      "cleared-corrupt-ws",
      clear,
      suffix,
    )
    remake()
    goOn()
    await expectRefused()
  },
)

test.each(ERASED_ACROSS_CLEARS)(
  "eraseCorrupt keeps a volume that $by made after a clear in $engine, before it retries",
  async ({ clear, suffix }) => {
    const name = "cleared-corrupt-retry-ws"
    const { storage, goOn, remake, expectRefused } = await eraseUntilVerdict(name, clear, suffix)
    // The page's Worker still has `meta` open, so another handle blocks the deletion.
    await holdFile(cleanup, volume(storage, name), "held")
    const removalsSinceClear = clearAfterFirstRemoval(storage, remake)
    goOn()
    await expectRefused()
    expect(removalsSinceClear()).toBe(0)
  },
)

test.each(CLEARS)(
  "eraseCorrupt that waits to confirm catalog damage keeps an unfinished volume made after a clear in %s",
  async (_, clear) => {
    const storage = withBrowserStorage()
    const name = "cleared-catalog-ws"
    await bootAndDispose(name)
    await volume(storage, name).removeEntry(rootExtentFile(storage, name))
    const unfinished = await snapshot(storage, name)
    storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
    const catalog = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
    for (const slot of [0, 1] as const)
      catalog.setFile(workspaceCatalogSlotName(slot), new Uint8Array([1, 2, 3]))
    const held = Promise.withResolvers<void>()
    cleanup.push(() => held.resolve())
    const holder = storage.locks.request(WORKSPACE_CATALOG_LOCK_NAME, () => held.promise)
    const erasing = rejection(eraseCorrupt(name))
    await storage.locks.whenQueued(WORKSPACE_CATALOG_LOCK_NAME)
    clearAndRemake(storage, clear, "", name, unfinished)
    held.resolve()
    await holder
    const failure = await erasing
    expect(await snapshot(storage, name)).toEqual(unfinished)
    expect(failure).toBeInstanceOf(VfsOwnerLostError)
  },
)

test("a missing root extent file is CORRUPT_DISK, and eraseCorrupt erases it", async () => {
  const storage = withBrowserStorage()
  await bootAndDispose("lost-root-ws")
  await volume(storage, "lost-root-ws").removeEntry(rootExtentFile(storage, "lost-root-ws"))
  const err = await rejection(namedRootRuntime("lost-root-ws").filesystem.ready())
  expect(err).toBeInstanceOf(VfsError)
  expect(err).toMatchObject({ code: "CORRUPT_DISK", vfs: OPFS_VFS })
  await eraseCorrupt("lost-root-ws")
  expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)?.hasDirectory("lost-root-ws")).toBe(false)
})

test("a root extent file cut short of the root record is CORRUPT_DISK", async () => {
  const storage = withBrowserStorage()
  await bootAndDispose("short-root-ws")
  volume(storage, "short-root-ws").setFile(
    rootExtentFile(storage, "short-root-ws"),
    new Uint8Array(0),
  )
  const err = await rejection(namedRootRuntime("short-root-ws").filesystem.ready())
  expect(err).toBeInstanceOf(VfsError)
  expect(err).toMatchObject({ code: "CORRUPT_DISK" })
})

/** A disk whose superblock reads cleanly and whose every block read fails with `error`. */
async function diskFailingReads(error: Error): Promise<ExtentDisk> {
  const formatted = new FaultingMemoryDisk()
  const driver = await DiskfsDriver.open(formatted, { formatIfEmpty: true, autoGc: false })
  await driver.release()
  const disk = formatted.cloneAfterCrash()
  return {
    readOnly: false,
    readMeta: (slot: 0 | 1, into: Uint8Array) => disk.readMeta(slot, into),
    read: () => Promise.reject(error),
  } as unknown as ExtentDisk
}

test.each([
  ["STORAGE_HANDOFF_TIMEOUT", new VfsError("STORAGE_HANDOFF_TIMEOUT", OPFS_VFS, "e0 still held")],
  ["STORAGE_UNAVAILABLE", new StorageUnavailableError("OPFS was revoked")],
  ["EIO", new VfsErrnoError(Errno.EIO, "e0 could not be opened")],
] as const)("a %s root record read keeps its own error through bootstrap", async (_, error) => {
  const failed = await rejection(bootstrapDiskfsVolume(await diskFailingReads(error), {}))
  expect(failed).toBe(error)
  expect(failed).not.toBeInstanceOf(CorruptDiskError)
})

test("eraseCorrupt without OPFS volumes fails ENOTSUP", async () => {
  const api = createWorkspacesApi({
    catalog: {} as never,
    leaseProvider: {} as never,
  })
  const err = await rejection(api.eraseCorrupt("anything"))
  expect(err).toBeInstanceOf(VfsErrnoError)
  expect(err).toMatchObject({ errno: Errno.ENOTSUP })
})
