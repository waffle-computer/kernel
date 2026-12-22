import { afterEach, beforeEach, expect, test } from "bun:test"
import { CorruptDiskError } from "../vfs/diskfs/format.js"
import { admitOnly } from "../vfs/diskfs/lock-root.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  WORKSPACE_CATALOG_DIR,
  opfsExtentFileName,
  workspaceCatalogSlotName,
} from "../vfs/diskfs/opfs-layout.js"
import {
  CatalogRowState,
  OpfsWorkspaceCatalog,
  WORKSPACE_CATALOG_LOCK_NAME,
  encodeCatalogSlot,
  readCatalogEntry,
  readCatalogRow,
  type CatalogRow,
  type OpfsCatalogWriter,
} from "../vfs/diskfs/workspace-catalog.js"
import {
  createBrowserCatalogStorage,
  createOpfsWorkspacesApi,
} from "../vfs/public/browser-workspaces.js"
import type { WorkspaceInfo } from "../vfs/public/types.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

let storage: FakeBrowserStorage

beforeEach(() => {
  storage = installFakeBrowserStorage()
})

afterEach(async () => {
  await storage.retire()
}, SUBPROCESS_TEST_MS)

const PUBLISHED: WorkspaceInfo = {
  id: "ws-first",
  name: "first",
  backend: "opfs",
  format: "waffle-diskfs-v1",
  retention: "best-effort",
  metadata: {},
  metadataVersion: 1,
}

const TORN = new Uint8Array([1, 2, 3])

/** Both slots as another page leaves them once it has published the first workspace. */
function publishFirstWorkspace(): void {
  const dir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  const row: CatalogRow = { state: CatalogRowState.ACTIVE, info: PUBLISHED }
  const rows = new Map([[PUBLISHED.id, row]])
  dir.setFile(workspaceCatalogSlotName(0), encodeCatalogSlot(5n, rows))
  dir.setFile(workspaceCatalogSlotName(1), encodeCatalogSlot(4n, rows))
}

const lockRequests = () =>
  storage.locks.requested.filter((name) => name === WORKSPACE_CATALOG_LOCK_NAME).length

const readers = [
  { name: "list()", read: () => createOpfsWorkspacesApi().list() },
  {
    name: "a filesystem start",
    read: async () => [(await readCatalogRow(PUBLISHED.id))?.info],
  },
  {
    name: "a filesystem start that knows its storage root",
    read: async () => {
      const admit = admitOnly(await navigator.storage.getDirectory())
      return [(await readCatalogEntry(PUBLISHED.id, admit))?.row.info]
    },
  },
]

/** A catalog whose two slots are both torn. */
function tearCatalog(): void {
  storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
  const dir = storage.opfs.peekDirectory(WORKSPACE_CATALOG_DIR)!
  dir.setFile(workspaceCatalogSlotName(0), TORN)
  dir.setFile(workspaceCatalogSlotName(1), TORN)
}

/** Start `read` while another page holds the catalog lock, until it waits for that lock. */
async function readBehindWriter(read: () => Promise<unknown>) {
  const done = Promise.withResolvers<void>()
  const writer = storage.locks.request(WORKSPACE_CATALOG_LOCK_NAME, () => done.promise)
  const release = () => {
    done.resolve()
    return writer
  }
  const reading = read()
  void reading.catch(() => {})
  try {
    // A read that answers without the lock ends the wait too, and fails the check below.
    await Promise.race([storage.locks.whenQueued(WORKSPACE_CATALOG_LOCK_NAME), reading])
    expect(storage.locks.queued(WORKSPACE_CATALOG_LOCK_NAME)).toHaveLength(1)
  } catch (error) {
    await release()
    throw error
  }
  return { reading, release }
}

for (const { name, read } of readers) {
  test(`${name} beside the first create of another page finds its workspace`, async () => {
    storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
    // The slots appear after this page looked for both and before it lists their directory.
    storage.hooks.onList = (path) => {
      if (path === WORKSPACE_CATALOG_DIR) publishFirstWorkspace()
    }
    expect(await read()).toEqual([PUBLISHED])
    expect(lockRequests()).toBe(1)
  })

  test(`${name} reports damage once it holds the catalog lock`, async () => {
    tearCatalog()
    const { reading, release } = await readBehindWriter(read)
    await release()
    await expect(reading).rejects.toBeInstanceOf(CorruptDiskError)
  })

  test(`${name} takes no lock while the catalog is healthy`, async () => {
    storage.opfs.addDirectory(WORKSPACE_CATALOG_DIR)
    publishFirstWorkspace()
    expect(await read()).toEqual([PUBLISHED])
    expect(lockRequests()).toBe(0)
    expect(storage.readFiles).toHaveLength(2)
  })
}

test("a start whose site was cleared while it confirmed damage loses its storage", async () => {
  tearCatalog()
  const admit = admitOnly(await navigator.storage.getDirectory())
  const { reading, release } = await readBehindWriter(() => readCatalogEntry(PUBLISHED.id, admit))
  storage.opfs.clearBucket()
  // A page opened since is making its first catalog, under a lock this start cannot see.
  tearCatalog()
  await release()
  await expect(reading).rejects.toBeInstanceOf(VfsOwnerLostError)
})

test("a transaction that lost the catalog lock does not write", async () => {
  await createOpfsWorkspacesApi().create({ name: "keep" })
  const base = createBrowserCatalogStorage()
  const writes: number[] = []
  const stopped = Promise.withResolvers<void>()
  const losingLock = (writer: OpfsCatalogWriter): OpfsCatalogWriter => ({
    async flushSlot(slot, expectedBytes) {
      await writer.flushSlot(slot, expectedBytes)
      await storage.locks.request(WORKSPACE_CATALOG_LOCK_NAME, { steal: true }, () => {})
    },
    async writeSlot(slot, bytes) {
      writes.push(slot)
      await writer.writeSlot(slot, bytes)
    },
  })
  const catalog = new OpfsWorkspaceCatalog({
    ...base,
    withWriter: (run, signal) =>
      base.withWriter((writer) => run(losingLock(writer)), signal).finally(stopped.resolve),
  })
  const change = catalog.transact(() => ({
    kind: "set",
    id: PUBLISHED.id,
    row: { state: CatalogRowState.ACTIVE, info: PUBLISHED },
    result: undefined,
  }))
  await expect(change).rejects.toThrow()
  await stopped.promise
  expect(writes).toEqual([])
  expect(await readCatalogRow(PUBLISHED.id)).toBeUndefined()
})

test("remove() finishes for a published workspace without a directory, and deletes nothing", async () => {
  const api = createOpfsWorkspacesApi()
  const { id } = await api.create({ name: "lost" })
  const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!
  await disks.removeEntry(id, { recursive: true })

  // A directory with that name appears at the removal's first write, which opens a slot the read
  // before it had already opened. Its files are not the removal's.
  storage.hooks.onOpenSyncAccessHandle = (path) => {
    if (!path.startsWith(`${WORKSPACE_CATALOG_DIR}/`) || disks.hasDirectory(id)) return
    if (storage.openedSyncHandles.filter((opened) => opened === path).length < 2) return
    disks.addDirectory(id)
    disks.peekDirectory(id)!.setFile(DISKFS_OPFS_META, TORN)
  }
  storage.openedSyncHandles.length = 0
  await api.remove(id)
  storage.hooks.onOpenSyncAccessHandle = undefined

  expect(await api.list()).toEqual([])
  expect((await readCatalogRow(id))?.state).toBe(CatalogRowState.DELETED)
  expect(disks.peekDirectory(id)?.peekFile(DISKFS_OPFS_META)).toEqual(TORN)
})

const REMOVAL_STOPS = [
  { last: "the deleting row", writes: 1, state: CatalogRowState.DELETING },
  { last: "the first deleted row", writes: 2, state: CatalogRowState.DELETED },
  { last: "the second deleted row", writes: 3, state: CatalogRowState.DELETED },
] as const

for (const { last, writes, state } of REMOVAL_STOPS) {
  test(`a removal without a directory that stopped after ${last} never deletes a later one`, async () => {
    const { id } = await createOpfsWorkspacesApi().create({ name: "lost" })
    const disks = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!
    await disks.removeEntry(id, { recursive: true })
    const base = createBrowserCatalogStorage()
    let written = 0
    const stopping = (writer: OpfsCatalogWriter): OpfsCatalogWriter => ({
      flushSlot: (slot, expectedBytes) => writer.flushSlot(slot, expectedBytes),
      async writeSlot(slot, bytes) {
        await writer.writeSlot(slot, bytes)
        if (++written === writes) throw new Error("The page stopped")
      },
    })
    const stopped = createOpfsWorkspacesApi({
      catalogStorage: {
        ...base,
        withWriter: (run, signal) => base.withWriter((writer) => run(stopping(writer)), signal),
      },
    })
    await expect(stopped.remove(id)).rejects.toThrow("The page stopped")
    expect((await readCatalogRow(id))?.state).toBe(state)
    disks.addDirectory(id)
    disks.peekDirectory(id)!.setFile(DISKFS_OPFS_META, TORN)

    const resumed = createOpfsWorkspacesApi().remove(id)
    // Only a removal that recorded nothing as deleted looks at the directory, and refuses it.
    if (state === CatalogRowState.DELETING)
      await expect(resumed).rejects.toBeInstanceOf(CorruptDiskError)
    else await resumed
    expect((await readCatalogRow(id))?.state).toBe(state)
    expect(disks.peekDirectory(id)?.peekFile(DISKFS_OPFS_META)).toEqual(TORN)
  })
}

test("remove() keeps a published workspace that has files but no meta", async () => {
  const api = createOpfsWorkspacesApi()
  const created = await api.create({ name: "partial" })
  const volume = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(created.id)!
  volume.setFile(opfsExtentFileName(0), TORN)
  await volume.removeEntry(DISKFS_OPFS_META)

  await expect(api.remove(created.id)).rejects.toBeInstanceOf(CorruptDiskError)
  expect(volume.peekFile(opfsExtentFileName(0))).toEqual(TORN)
  expect(await api.list()).toEqual([created])
})
