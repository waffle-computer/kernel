import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  DISKFS_OPFS_ROOT,
  ensureStorageRoot,
  findStorageRoot,
  STORAGE_ROOT_MARK,
  WORKSPACE_CATALOG_DIR,
} from "../vfs/diskfs/opfs-layout.js"
import { createBrowserWorkspacesApi } from "../vfs/public/browser-workspaces.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { FakeOpfsDirectory } from "./fixtures/fake-opfs.js"

const CONTEXT = "test storage"
const SUFFIXED = /^waffle-disks-[0-9a-f-]{36}$/

let storage: FakeBrowserStorage
beforeEach(() => {
  storage = installFakeBrowserStorage({ empty: true })
})
afterEach(() => storage.retire())

async function directories(): Promise<string[]> {
  const names: string[] = []
  for await (const [name] of storage.opfs.entries()) names.push(name)
  return names.toSorted()
}

/** Make every OPFS call on the fake storage answer after a random number of turns. */
function scatterCalls(random: () => number): () => void {
  const prototype = FakeOpfsDirectory.prototype
  const { getDirectoryHandle, getFileHandle, removeEntry } = prototype
  const later = async () => {
    for (let turns = Math.floor(random() * 6); turns > 0; turns--) await Promise.resolve()
  }
  prototype.getDirectoryHandle = async function (...args) {
    await later()
    const found = await getDirectoryHandle.apply(this, args)
    await later()
    return found
  }
  prototype.getFileHandle = async function (...args) {
    await later()
    const found = await getFileHandle.apply(this, args)
    await later()
    return found
  }
  prototype.removeEntry = async function (...args) {
    await later()
    await removeEntry.apply(this, args)
    await later()
  }
  return () => {
    prototype.getDirectoryHandle = getDirectoryHandle
    prototype.getFileHandle = getFileHandle
    prototype.removeEntry = removeEntry
  }
}

/** A seeded generator, so a failing schedule can be run again. */
function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return state / 2 ** 32
  }
}

test("a site with no storage has no root, and looking for one writes nothing", async () => {
  expect(await findStorageRoot(CONTEXT)).toBeUndefined()
  expect(await directories()).toEqual([])
})

test("storage made after a clear never takes a name used before it", async () => {
  const seen = new Set<string>()
  for (let round = 0; round < 3; round++) {
    const root = await ensureStorageRoot(CONTEXT)
    expect(root.disks).toMatch(SUFFIXED)
    expect(root.catalog).toBe(root.disks.replace(DISKFS_OPFS_ROOT, WORKSPACE_CATALOG_DIR))
    expect((await findStorageRoot(CONTEXT))?.disks).toBe(root.disks)
    expect((await ensureStorageRoot(CONTEXT)).disks).toBe(root.disks)
    seen.add(root.disks)
    storage.opfs.clearBucket()
  }
  expect(seen.size).toBe(3)
})

test.each([DISKFS_OPFS_ROOT, WORKSPACE_CATALOG_DIR])(
  "a site that has only %s keeps it",
  async (name) => {
    storage.opfs.addDirectory(name)
    const root = await ensureStorageRoot(CONTEXT)
    expect([root.disks, root.catalog]).toEqual([DISKFS_OPFS_ROOT, WORKSPACE_CATALOG_DIR])
    expect(await directories()).toEqual([name])
  },
)

test("a root an older page makes without a suffix does not replace the elected one", async () => {
  const elected = await ensureStorageRoot(CONTEXT)
  storage.opfs.addDirectory(DISKFS_OPFS_ROOT)
  expect((await ensureStorageRoot(CONTEXT)).disks).toBe(elected.disks)
})

test("a candidate its page never marked is not used, and the next election removes it", async () => {
  storage.opfs.addDirectory(`${DISKFS_OPFS_ROOT}-abandoned`)
  expect(await findStorageRoot(CONTEXT)).toBeUndefined()
  const root = await ensureStorageRoot(CONTEXT)
  expect(root.disks).toMatch(SUFFIXED)
  expect(await directories()).toEqual([root.disks])
})

test("a directory a cleared page brought back is neither used nor in the way", async () => {
  const left = `${DISKFS_OPFS_ROOT}-left`
  storage.opfs.addDirectory(left)
  storage.opfs.peekDirectory(left)!.addDirectory("volume")
  const root = await ensureStorageRoot(CONTEXT)
  expect(root.disks).toMatch(SUFFIXED)
  expect(await directories()).toEqual([root.disks, left].toSorted())
  expect((await findStorageRoot(CONTEXT))?.disks).toBe(root.disks)
})

test("an election that never succeeds ends with the browser's error", async () => {
  storage.hooks.onGetFile = () => {
    throw new DOMException("no luck", "UnknownError")
  }
  await expect(ensureStorageRoot(CONTEXT)).rejects.toThrow("no luck")
  expect(await directories()).toEqual([])
})

test("the volumes' directory of a cleared root is not made again", async () => {
  const root = await ensureStorageRoot(CONTEXT)
  storage.opfs.evict(root.disks)
  await expect(root.openDisks(true)).rejects.toThrow("not found")
  expect(await directories()).toEqual([])
})

test("pages that elect at the same time, with no lock, end with one root", async () => {
  for (let seed = 1; seed <= 200; seed++) {
    storage.opfs.clearBucket()
    const restore = scatterCalls(seeded(seed))
    try {
      const roots = await Promise.all(
        Array.from({ length: 5 }, () => ensureStorageRoot(CONTEXT).then(({ disks }) => disks)),
      )
      expect({ seed, roots: new Set(roots).size }).toEqual({ seed, roots: 1 })
      expect(storage.opfs.peekDirectory(roots[0]!)?.hasFile(STORAGE_ROOT_MARK)).toBe(true)
    } finally {
      restore()
    }
  }
})

test("the catalog and the volumes of a new site share one suffix", async () => {
  const workspaces = createBrowserWorkspacesApi()
  const { id } = await workspaces.create({ name: "first" })
  const root = await findStorageRoot(CONTEXT)
  expect(await directories()).toEqual([root!.disks, root!.catalog].toSorted())
  expect(storage.opfs.peekDirectory(root!.disks)?.hasDirectory(id)).toBe(true)
  expect((await workspaces.list()).map((info) => info.id)).toEqual([id])
  await workspaces.remove(id)
  expect(storage.opfs.peekDirectory(root!.disks)?.hasDirectory(id)).toBe(false)
})
