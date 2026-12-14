import { afterEach, expect, test } from "bun:test"
import { WORKSPACE_CATALOG_DIR, workspaceCatalogSlotName } from "../vfs/diskfs/opfs-layout.js"
import { CorruptDiskError } from "../vfs/diskfs/format.js"
import { readCatalogRow } from "../vfs/diskfs/workspace-catalog.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"

const restores: (() => void)[] = []

afterEach(() => {
  for (const restore of restores.splice(0).toReversed()) restore()
})

test("readCatalogRow reads published OPFS catalog entries and fails closed on read errors or dual corruption", async () => {
  const storage = installFakeBrowserStorage()
  restores.push(() => storage.restore())
  const workspace = await createBrowserWorkspacesApi().create({ name: "catalogued" })
  expect(await readCatalogRow(workspace.id)).toMatchObject({
    info: { id: workspace.id, backend: "opfs" },
    state: "active",
  })

  // Inject an I/O failure while reading the OPFS catalog slot.
  storage.hooks.onReadFile = (path) => {
    if (path.startsWith(`${WORKSPACE_CATALOG_DIR}/`)) {
      throw new DOMException("Read aborted", "AbortError")
    }
  }
  const failure = await readCatalogRow(workspace.id).then(
    () => undefined,
    (error: unknown) => error,
  )
  storage.hooks.onReadFile = undefined
  expect(failure).toBeInstanceOf(VfsErrnoError)
  expect((failure as VfsErrnoError).errno).toBe(Errno.EIO)

  // Corrupting both slots of an established catalog fails closed with CorruptDiskError.
  const catDir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  catDir.setFile(workspaceCatalogSlotName(0), new Uint8Array([1, 2, 3, 4]))
  catDir.setFile(workspaceCatalogSlotName(1), new Uint8Array([5, 6, 7, 8]))
  const corrupt = await readCatalogRow(workspace.id).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(corrupt).toBeInstanceOf(CorruptDiskError)
})
