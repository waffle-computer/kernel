import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import {
  attachOpfsIoWorkerPort,
  OpfsIoWorkerEngine,
  type OpfsIoRequest,
} from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  opfsExtentFileName,
  WORKSPACE_CATALOG_DIR,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES } from "../vfs/diskfs/opfs-messages.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { OwnerLossReason, VfsError } from "../vfs/runtime-error.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { removeOpfsVolumeDirectory } from "../vfs/public/browser-workspace-disk.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import {
  breakOrigin,
  CLEARS,
  clearAfterFirstRemoval,
  clearOnFirstContention,
  holdFile,
  volumeDir,
} from "./fixtures/cleared-origin.js"
import { failedState, lockReleased, openOpfsVolume } from "./fixtures/opfs-volume.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)
const dec = new TextDecoder()
/** Long enough that a handle held for the whole test is still waited on when storage is cleared. */
const HANDOFF_MS = 10_000
/** The extent another handle holds while the volume waits for it. */
const HELD_EXTENT = 5
const LOST = { ok: false, code: OpfsIoErrorCode.STORAGE_LOST }
const BROKEN_ORIGIN = "the state had changed since it was read from disk"

function invalidState(): DOMException {
  return new DOMException(BROKEN_ORIGIN, "InvalidStateError")
}

const open = (name: string) => openOpfsVolume(cleanup, name)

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

describe.each(CLEARS)("as %s clears site data", (_engine, clear) => {
  test("a live volume after Clear site data is storage-lost, never breaks the origin, and opens again", async () => {
    const storage = withBrowserStorage()
    const first = open("cleared-live")
    await first.fs.ready()
    await first.fs.writeFile("/kept.txt", "kept")
    await first.fs.sync()
    const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)
    const [volume] = disks ? await Array.fromAsync(disks.values()) : []
    if (!volume) throw new Error("No volume was created")
    clear(storage.opfs)

    await first.fs.writeFile("/after.txt", "after").catch(() => {})
    const error = await rejection(first.fs.sync())
    expect(error).toBeInstanceOf(VfsOwnerLostError)
    await failedState(first.fs)
    expect(first.losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
    expect(storage.opfs.originBroken).toBe(false)
    await first.fs.dispose()
    // The lost volume closes its handles on the old files, then lets the lock go, on its own.
    await lockReleased(storage, workspaceLockName(volume.name))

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
    ["a detach", { kind: OpfsIoKind.DETACH, stamp: true }],
    ["a storage check", { kind: OpfsIoKind.CHECK }],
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
    clear(storage.opfs)
    let closed = 0
    storage.hooks.close = () => (closed += 1)

    expect(await request(body)).toMatchObject(LOST)
    expect(storage.opfs.originBroken).toBe(false)
    // In a Chromium profile on disk, closing a handle on cleared storage never returns.
    expect(closed).toBe(0)
  })

  test("Clear site data during an extent's handoff wait ends it storage-lost without opening into the old storage", async () => {
    const storage = withBrowserStorage()
    const dir = "cleared-extent-wait"
    const request = await openEngine(dir)
    await holdFile(cleanup, await volumeDir(storage, dir), opfsExtentFileName(HELD_EXTENT))
    clearOnFirstContention(storage, clear)

    expect(await request({ kind: OpfsIoKind.PROVISION, extent: HELD_EXTENT })).toMatchObject(LOST)
    expect(storage.opfs.originBroken).toBe(false)
  })

  test("Clear site data during meta's handoff wait ends the open storage-lost without opening into the old storage", async () => {
    const storage = withBrowserStorage()
    const dir = "cleared-meta-wait"
    await holdFile(cleanup, await volumeDir(storage, dir), DISKFS_OPFS_META)
    clearOnFirstContention(storage, clear)

    expect(await engineRequests()(openRequest(dir))).toMatchObject(LOST)
    expect(storage.opfs.originBroken).toBe(false)
  })

  test("Clear site data while an extent reclaim waits ends it storage-lost without removing through the old storage", async () => {
    const storage = withBrowserStorage()
    const dir = "cleared-reclaim-wait"
    const request = await openEngine(dir)
    await holdFile(cleanup, await volumeDir(storage, dir), opfsExtentFileName(HELD_EXTENT))
    const removalsSinceClear = clearAfterFirstRemoval(storage, clear)

    expect(await request({ kind: OpfsIoKind.RECLAIM_EXTENT, extent: HELD_EXTENT })).toMatchObject(
      LOST,
    )
    expect(removalsSinceClear()).toBe(0)
    expect(storage.opfs.originBroken).toBe(false)
  })

  test("Clear site data while a volume removal waits ends it without removing through the old storage", async () => {
    const storage = withBrowserStorage()
    const dir = "cleared-removal-wait"
    await holdFile(cleanup, await volumeDir(storage, dir), DISKFS_OPFS_META)
    const removalsSinceClear = clearAfterFirstRemoval(storage, clear)

    await removeOpfsVolumeDirectory(dir, HANDOFF_MS)
    expect(removalsSinceClear()).toBe(0)
    expect(storage.opfs.originBroken).toBe(false)
  })
})

test("a storage check ends a volume at once while a clear that waits for it blocks a file open", async () => {
  const storage = withBrowserStorage()
  const { port1: port, port2 } = new MessageChannel()
  cleanup.push(() => port.close())
  const answers = new Map<number, unknown>()
  const answered = async (id: number) => {
    while (!answers.has(id)) await Bun.sleep(1)
    return answers.get(id)
  }
  port.onmessage = ({ data }) => answers.set(data.id, data)
  attachOpfsIoWorkerPort(port2)
  const send = (id: number, body: object) => port.postMessage({ id, incarnation: 1, ...body })
  send(1, openRequest("stalled-clear"))
  expect(await answered(1)).toMatchObject({ ok: true })
  const opening = Promise.withResolvers<void>()
  storage.hooks.onGetFile = (path) => {
    if (!path.endsWith(opfsExtentFileName(0))) return
    storage.opfs.stallClear()
    opening.resolve()
  }
  send(2, { kind: OpfsIoKind.PROVISION, extent: 0 })
  await opening.promise
  send(3, { kind: OpfsIoKind.CHECK })
  expect(await answered(3)).toMatchObject(LOST)
  expect(answers.has(2)).toBe(false)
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
  "InvalidStateError resolving %s after a successful listing is EIO naming it",
  async (_, hook, pathOf) => {
    const storage = withBrowserStorage()
    const dir = "broken-step"
    storage.hooks[hook] = (path: string) => {
      if (path === pathOf(dir)) throw invalidState()
    }

    expect(await engineRequests()(openRequest(dir))).toMatchObject({
      ok: false,
      code: OpfsIoErrorCode.EIO,
      detail: { name: "InvalidStateError", message: BROKEN_ORIGIN, file: pathOf(dir) },
    })
  },
)

test("a permanently stale directory is never retried and the next open uses the replacement", async () => {
  const storage = withBrowserStorage()
  const stale = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!
  let calls = 0
  stale.getDirectoryHandle = async () => {
    calls++
    storage.opfs.addDirectory(DISKFS_OPFS_ROOT)
    throw invalidState()
  }
  const request = engineRequests()
  expect(await request(openRequest("repaired"))).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.EIO,
  })
  expect(calls).toBe(1)
  expect(await request(openRequest("repaired"))).toMatchObject({ ok: true })
  expect(await request({ kind: OpfsIoKind.DETACH, stamp: false })).toMatchObject({ ok: true })
})

test("a stale catalog handle fails once and a new write uses the new directory", async () => {
  const storage = withBrowserStorage()
  storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
  const stale = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  let calls = 0
  stale.getFileHandle = async () => {
    calls++
    storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
    throw invalidState()
  }
  const request = engineRequests()
  const bytes = new Uint8Array([7, 11])
  const write = {
    kind: OpfsIoKind.CATALOG_WRITE,
    slot: 0,
    bytes: bytes.buffer,
    handoffMs: HANDOFF_MS,
  }
  expect(await request(write)).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.EIO,
    detail: { file: `${WORKSPACE_CATALOG_DIR}/${workspaceCatalogSlotName(0)}` },
  })
  expect(calls).toBe(1)
  expect(await request(write)).toMatchObject({ ok: true })
  const current = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  expect(current.peekFile(workspaceCatalogSlotName(0))).toEqual(bytes)
})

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
    detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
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
