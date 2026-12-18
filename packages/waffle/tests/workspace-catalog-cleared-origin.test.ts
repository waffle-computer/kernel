import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import {
  OpfsIoKind,
  DISKFS_OPFS_ROOT,
  WORKSPACE_CATALOG_DIR,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import type { OpfsCatalogStorage } from "../vfs/diskfs/workspace-catalog.js"
import { Errno } from "../vfs/errno.js"
import {
  createBrowserCatalogStorage,
  createOpfsWorkspacesApi,
} from "../vfs/public/browser-workspaces.js"
import { OPFS_VFS, VfsError } from "../vfs/runtime-error.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import {
  breakOrigin,
  CLEARS,
  clearOnFirstContention,
  fakeDirectory,
  holdFile,
} from "./fixtures/cleared-origin.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)
/** Long enough that a slot held for the whole test is still waited on when storage is cleared. */
const HANDOFF_MS = 10_000
const opfsSource = { opfsIo: testOpfsWorker }

function workspaces(options: Parameters<typeof createOpfsWorkspacesApi>[0] = {}) {
  return createOpfsWorkspacesApi({ opfsSource, ...options })
}

/** Hold both catalog slots with another page's sync handles. */
async function holdCatalog(storage: FakeBrowserStorage): Promise<void> {
  const dir = await fakeDirectory(storage, [WORKSPACE_CATALOG_DIR])
  for (const slot of [0, 1] as const) await holdFile(cleanup, dir, workspaceCatalogSlotName(slot))
}

test.each(CLEARS)(
  "%s: Clear site data during a catalog slot's handoff wait is storage-lost without opening into the old storage",
  async (_, clear) => {
    const storage = withBrowserStorage()
    await holdCatalog(storage)
    clearOnFirstContention(storage, clear)
    const request = {
      id: 1,
      incarnation: 0,
      kind: OpfsIoKind.CATALOG_WRITE,
      slot: 0,
      bytes: new ArrayBuffer(8),
      handoffMs: HANDOFF_MS,
    } as const satisfies OpfsIoRequest

    const { response } = await new OpfsIoWorkerEngine().handle(request)
    expect(response).toMatchObject({ ok: false, code: OpfsIoErrorCode.STORAGE_LOST })
    expect(storage.opfs.originBroken).toBe(false)
  },
)

test.each(CLEARS)(
  "%s: workspaces.create() whose catalog write meets Clear site data mid-wait rejects OWNER_LOST and leaves the origin working",
  async (_, clear) => {
    const storage = withBrowserStorage()
    await workspaces().create({ name: "before-the-clear" })
    await holdCatalog(storage)
    clearOnFirstContention(storage, clear)

    const error = await rejection(workspaces().create({ name: "during-the-clear" }))
    expect(error).toBeInstanceOf(VfsOwnerLostError)
    expect((error as Error).message).toContain("is gone")
    expect(storage.opfs.originBroken).toBe(false)
  },
)

test("workspaces.create() in an origin a stale handle broke rejects STORAGE_RESTART_REQUIRED", async () => {
  const storage = withBrowserStorage()
  await breakOrigin(storage)

  const error = await rejection(workspaces().create({ name: "broken-origin" }))
  expect(error).toBeInstanceOf(VfsError)
  expect(error).toMatchObject({
    code: VfsErrorCode.StorageRestartRequired,
    detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
  })
  expect(await rejection(workspaces().list())).toMatchObject({
    code: VfsErrorCode.StorageRestartRequired,
  })
})

/** Catalog storage whose writes fail with `failure` while it is set. */
function failingCatalogStorage(): { storage: OpfsCatalogStorage; fail(error?: Error): void } {
  const base = createBrowserCatalogStorage()
  let failure: Error | undefined
  const writeSlot =
    (write: (slot: 0 | 1, bytes: Uint8Array) => Promise<void>) =>
    (slot: 0 | 1, bytes: Uint8Array) =>
      failure ? Promise.reject(failure) : write(slot, bytes)
  const storage: OpfsCatalogStorage = {
    readSlots: () => base.readSlots(),
    retirePending: () => base.retirePending?.() ?? Promise.resolve(),
    withCatalogLock: (body) => base.withCatalogLock(body),
    withWriter: (run) =>
      base.withWriter((writer) =>
        run({
          flushSlot: (slot, bytes) => writer.flushSlot(slot, bytes),
          writeSlot: writeSlot((slot, bytes) => writer.writeSlot(slot, bytes)),
        }),
      ),
  }
  return {
    storage,
    fail(error) {
      failure = error
    },
  }
}

test.each([
  [
    VfsErrorCode.StorageRestartRequired,
    () => new VfsError(VfsErrorCode.StorageRestartRequired, OPFS_VFS, "restart the browser"),
  ],
  [
    VfsErrorCode.OwnerLost,
    () => new VfsOwnerLostError("OPFS waffle-workspace-catalog/slot-0.bin is gone"),
  ],
])(
  "completing a half-published workspace that fails %s rejects list() and inspect() instead of hiding it",
  async (code, failure) => {
    withBrowserStorage()
    const catalog = failingCatalogStorage()
    let halfPublished: string | undefined
    const creator = workspaces({
      catalogStorage: catalog.storage,
      onDraftStage: (stage, id) => {
        if (stage !== "between-publish-slots") return
        halfPublished = id
        catalog.fail(new DOMException("Quota exceeded", "QuotaExceededError"))
      },
    })
    expect(await rejection(creator.create({ name: "half-published" }))).toMatchObject({
      errno: Errno.ENOSPC,
    })
    if (!halfPublished) throw new Error("The create never reached its second publication slot")

    catalog.fail(failure())
    const reader = workspaces({ catalogStorage: catalog.storage })
    expect(await rejection(reader.list())).toMatchObject({ code })
    expect(await rejection(reader.inspect(halfPublished))).toMatchObject({ code })
  },
)
