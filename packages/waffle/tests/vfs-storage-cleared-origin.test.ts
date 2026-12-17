import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import type { SharedFilesystemState } from "../browser/shared-fs-state.js"
import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  opfsExtentFileName,
  WORKSPACE_CATALOG_DIR,
} from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES } from "../vfs/diskfs/opfs-messages.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { OwnerLossReason, VfsError, type OwnerLoss } from "../vfs/runtime-error.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import type { FakeOpfsDirectory } from "./fixtures/fake-opfs.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)
const Kernel = kernelWorkerClass()
const dec = new TextDecoder()
/** Long enough that a handle held for the whole test is still waited on when storage is cleared. */
const HANDOFF_MS = 10_000
/** The extent another handle holds while the volume waits for it. */
const HELD_EXTENT = 5
const LOST = { ok: false, code: OpfsIoErrorCode.STORAGE_LOST }
const BROKEN_ORIGIN = "the state had changed since it was read from disk"
/** How long a lost volume may take to let its lock go, and how often the test looks. */
const LOCK_WAIT_MS = 10_000
const LOCK_POLL_MS = 10

function invalidState(): DOMException {
  return new DOMException(BROKEN_ORIGIN, "InvalidStateError")
}

function open(name: string) {
  const fs = new SharedFilesystem({
    worker: () => new Kernel() as unknown as Worker,
    opfsIo: testOpfsWorker,
    storage: "opfs",
    name,
  })
  const losses: OwnerLoss[] = []
  fs.onOwnershipLost = (loss) => losses.push(loss)
  cleanup.push(() => fs.dispose())
  return { fs, losses }
}

function failed(fs: SharedFilesystem): Promise<SharedFilesystemState> {
  if (fs.state.status === "failed") return Promise.resolve(fs.state)
  const seen = Promise.withResolvers<SharedFilesystemState>()
  fs.onStateChange = (state) => {
    if (state.status === "failed") seen.resolve(state)
  }
  return seen.promise
}

/** Requests to one I/O Worker engine, numbered in order, all of its first incarnation. */
function engineRequests(engine = new OpfsIoWorkerEngine()) {
  let id = 0
  return async (body: Record<string, unknown>) =>
    (await engine.handle({ id: ++id, incarnation: 1, ...body } as OpfsIoRequest)).response
}

function openRequest(dir: string) {
  return {
    kind: OpfsIoKind.OPEN,
    dirName: dir,
    create: true,
    readOnly: false,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES + 1,
    handoffMs: HANDOFF_MS,
    openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(1).buffer,
  }
}

/** An I/O Worker engine with `dir` open and writable. */
async function openEngine(dir: string) {
  const request = engineRequests()
  expect(await request(openRequest(dir))).toMatchObject({ ok: true })
  return request
}

/** The volume directory `dir`, made if missing, through handles from before any clear. */
async function volumeDir(storage: FakeBrowserStorage, dir: string): Promise<FakeOpfsDirectory> {
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  return disks.getDirectoryHandle(dir, { create: true })
}

/** Hold `name` in `dir` with a sync handle of another page's, as a page that is closing does. */
async function holdFile(dir: FakeOpfsDirectory, name: string): Promise<void> {
  const handle = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle()
  cleanup.push(() => handle.close())
}

/** Clear site data the first time an open meets contention, so the clear lands mid-wait. */
function clearOnFirstContention(storage: FakeBrowserStorage): void {
  storage.hooks.contentionError = () => {
    storage.hooks.contentionError = undefined
    storage.opfs.clearBucket()
    return undefined
  }
}

/** Resolves once nothing holds the Web Lock `name`; a hang cap fails it after `LOCK_WAIT_MS`. */
async function released(storage: FakeBrowserStorage, name: string): Promise<void> {
  const deadline = performance.now() + LOCK_WAIT_MS
  while (storage.locks.held(name)) {
    if (performance.now() > deadline) throw new Error(`${name} is still held`)
    await Bun.sleep(LOCK_POLL_MS)
  }
}

/** Break the origin as another page does: one create through a handle from before a clear. */
async function breakOrigin(storage: FakeBrowserStorage): Promise<void> {
  const stale = await volumeDir(storage, "other-page")
  storage.opfs.clearBucket()
  await stale.getFileHandle("probe", { create: true }).catch(() => {})
  expect(storage.opfs.originBroken).toBe(true)
}

test("a live volume after Clear site data is storage-lost, never breaks the origin, and opens again", async () => {
  const storage = withBrowserStorage()
  const first = open("cleared-live")
  await first.fs.ready()
  await first.fs.writeFile("/kept.txt", "kept")
  await first.fs.sync()
  const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)
  const [[dir] = []] = disks ? await Array.fromAsync(disks.entries()) : []
  if (!dir) throw new Error("No volume was created")
  storage.opfs.clearBucket()

  await first.fs.writeFile("/after.txt", "after").catch(() => {})
  const error = await rejection(first.fs.sync())
  expect(error).toBeInstanceOf(VfsOwnerLostError)
  await failed(first.fs)
  expect(first.losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(storage.opfs.originBroken).toBe(false)
  await first.fs.dispose()
  // The lost volume closes its handles on the old files, then lets the lock go, on its own.
  await released(storage, workspaceLockName(dir))

  const next = open("cleared-live")
  await next.fs.ready()
  await next.fs.writeFile("/fresh.txt", "fresh")
  await next.fs.sync()
  expect(dec.decode(await next.fs.readFile("/fresh.txt"))).toBe("fresh")
  expect(storage.opfs.originBroken).toBe(false)
})

test.each([
  ["an uncached extent provisioned", { kind: OpfsIoKind.PROVISION, extent: 3 }],
  ["an uncached extent read", { kind: OpfsIoKind.READ, extent: 2, block: 0 }],
  ["an extent reclaimed", { kind: OpfsIoKind.RECLAIM_EXTENT, extent: 0 }],
  [
    "a checkpoint",
    {
      kind: OpfsIoKind.PUBLISH_ROOT,
      expectedSequence: "0",
      slot: 0,
      bytes: new Uint8Array(BLOCK_SIZE).buffer,
    },
  ],
])("%s after Clear site data is storage-lost and leaves the origin working", async (_, body) => {
  const storage = withBrowserStorage()
  const request = await openEngine("cleared-engine")
  // The handle cap keeps two extents open, so provisioning 0 last closes extent 2's handle.
  for (const extent of [2, 4, 0]) {
    expect(await request({ kind: OpfsIoKind.PROVISION, extent })).toMatchObject({ ok: true })
  }
  storage.opfs.clearBucket()

  expect(await request(body)).toMatchObject(LOST)
  expect(storage.opfs.originBroken).toBe(false)
})

test("Clear site data during an extent's handoff wait ends it storage-lost without opening into the old storage", async () => {
  const storage = withBrowserStorage()
  const dir = "cleared-extent-wait"
  const request = await openEngine(dir)
  await holdFile(await volumeDir(storage, dir), opfsExtentFileName(HELD_EXTENT))
  clearOnFirstContention(storage)

  expect(await request({ kind: OpfsIoKind.PROVISION, extent: HELD_EXTENT })).toMatchObject(LOST)
  expect(storage.opfs.originBroken).toBe(false)
})

test("Clear site data during meta's handoff wait ends the open storage-lost without opening into the old storage", async () => {
  const storage = withBrowserStorage()
  const dir = "cleared-meta-wait"
  await holdFile(await volumeDir(storage, dir), DISKFS_OPFS_META)
  clearOnFirstContention(storage)

  expect(await engineRequests()(openRequest(dir))).toMatchObject(LOST)
  expect(storage.opfs.originBroken).toBe(false)
})

test("opening a volume in an origin a stale handle broke is STORAGE_RESTART_REQUIRED at the disks root", async () => {
  const storage = withBrowserStorage()
  await breakOrigin(storage)

  expect(await engineRequests()(openRequest("broken-open"))).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.STORAGE_RESTART_REQUIRED,
    detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
  })
})

test.each([
  ["the volume directory", "onGetDirectory", (dir: string) => `${DISKFS_OPFS_ROOT}/${dir}`],
  ["meta", "onGetFile", (dir: string) => `${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`],
] as const)(
  "InvalidStateError resolving %s during an open is STORAGE_RESTART_REQUIRED naming it",
  async (_, hook, pathOf) => {
    const storage = withBrowserStorage()
    const dir = "broken-step"
    storage.hooks[hook] = (path: string) => {
      if (path === pathOf(dir)) throw invalidState()
    }

    expect(await engineRequests()(openRequest(dir))).toMatchObject({
      ok: false,
      code: OpfsIoErrorCode.STORAGE_RESTART_REQUIRED,
      detail: { name: "InvalidStateError", message: BROKEN_ORIGIN, file: pathOf(dir) },
    })
  },
)

test("a catalog write in an origin a stale handle broke is STORAGE_RESTART_REQUIRED", async () => {
  const storage = withBrowserStorage()
  await breakOrigin(storage)

  expect(
    await engineRequests()({
      kind: OpfsIoKind.CATALOG_WRITE,
      slot: 0,
      bytes: new ArrayBuffer(8),
      handoffMs: HANDOFF_MS,
    }),
  ).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.STORAGE_RESTART_REQUIRED,
    detail: { name: "InvalidStateError", file: WORKSPACE_CATALOG_DIR },
  })
})

test("a filesystem opened in an origin a stale handle broke fails STORAGE_RESTART_REQUIRED with the browser's error", async () => {
  const storage = withBrowserStorage()
  await breakOrigin(storage)
  const { fs } = open("broken-filesystem")

  const error = await rejection(fs.ready())
  expect(error).toBeInstanceOf(VfsError)
  const { code, detail } = error as VfsError
  expect({ code, detail }).toMatchObject({
    code: VfsErrorCode.StorageRestartRequired,
    detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
  })
  expect(detail?.message).toContain(BROKEN_ORIGIN)
})
