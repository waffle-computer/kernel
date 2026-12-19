import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  DISKFS_OPFS_ROOT,
  ensureStorageRoot,
  findStorageRoot,
  STORAGE_ROOT_MARK,
  type StorageRoot,
  WORKSPACE_CATALOG_DIR,
} from "../vfs/diskfs/opfs-layout.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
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

test.each([
  ["no storage", []],
  ["volumes without a suffix", [DISKFS_OPFS_ROOT]],
  ["a catalog without a suffix", [WORKSPACE_CATALOG_DIR]],
] as const)(
  "beside %s, an open file in a directory a cleared page brought back blocks nobody",
  async (_, plain) => {
    const left = `${DISKFS_OPFS_ROOT}-left`
    for (const name of [...plain, left]) storage.opfs.addDirectory(name)
    storage.opfs.peekDirectory(left)!.addDirectory("volume")
    const volume = storage.opfs.peekDirectory(left)!.peekDirectory("volume")!
    const file = await volume.getFileHandle("meta", { create: true })
    const held = await file.createSyncAccessHandle()
    const { disks } = await ensureStorageRoot(CONTEXT)
    expect(disks).toMatch(plain.length > 0 ? DISKFS_OPFS_ROOT : SUFFIXED)
    expect(disks).not.toBe(left)
    expect((await findStorageRoot(CONTEXT))?.disks).toBe(disks)
    expect(volume.hasFile("meta")).toBe(true)
    held.close()
  },
)

/** Run `change` right before the OPFS listing number `nth` from now. */
function beforeListing(nth: number, change: () => void): void {
  let lists = 0
  storage.hooks.onList = () => {
    lists += 1
    if (lists === nth) change()
  }
}

/** Clear every storage type, after which a page opened now uses OPFS. */
function clearUnderNewPage(): void {
  storage.opfs.clearBucket()
  void storage.opfs.getDirectoryHandle("new-page", { create: true })
}

test.each([
  ["looking for a root", 1, findStorageRoot],
  ["an election's first listing", 1, ensureStorageRoot],
  ["an election's second listing", 2, ensureStorageRoot],
] as const)("a clear a new page followed does not fail %s", async (_, nth, find) => {
  beforeListing(nth, clearUnderNewPage)
  const root = await find(CONTEXT)
  expect(root?.disks).toEqual(
    find === ensureStorageRoot ? expect.stringMatching(SUFFIXED) : undefined,
  )
  expect(await directories()).toEqual(["new-page"].concat(root?.disks ?? []))
})

test("a broken site is reported, until another page clears it", async () => {
  const old = storage.opfs.handle()
  const breakSite = async () => {
    storage.opfs.clearBucket()
    await old.getDirectoryHandle("stale", { create: true }).catch(() => {})
    expect(storage.opfs.originBroken).toBe(true)
  }
  await breakSite()
  for (const find of [findStorageRoot, ensureStorageRoot])
    expect(await find(CONTEXT).catch((error: unknown) => error)).toMatchObject({
      code: VfsErrorCode.StorageRestartRequired,
      detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
    })

  // The first listing finds it broken. Before the next one, another page cleared the site.
  beforeListing(2, () => storage.opfs.clearBucket())
  expect((await ensureStorageRoot(CONTEXT)).disks).toMatch(SUFFIXED)
})

test("a site where a listing works and every create fails is reported too", async () => {
  let refused = 0
  storage.hooks.onGetDirectory = (_, create) => {
    if (!create) return
    refused += 1
    throw new DOMException("the disk failed", "InvalidStateError")
  }
  const error = await ensureStorageRoot(CONTEXT).catch((reason: unknown) => reason)
  expect(error).toMatchObject({
    code: VfsErrorCode.StorageRestartRequired,
    detail: { name: "InvalidStateError", message: "the disk failed" },
  })
  expect(refused).toBe(3)
})

test("a candidate its page marks while another page removes it is the root", async () => {
  const other = `${DISKFS_OPFS_ROOT}-other`
  storage.opfs.addDirectory(other)
  storage.hooks.onRemoveEntry = (path) => {
    if (path === other)
      storage.opfs.peekDirectory(other)!.setFile(STORAGE_ROOT_MARK, new Uint8Array())
  }
  expect((await ensureStorageRoot(CONTEXT)).disks).toBe(other)
  expect(await directories()).toEqual([other])
})

test("an empty candidate the browser would not remove is removed by the next attempt", async () => {
  const other = `${DISKFS_OPFS_ROOT}-other`
  storage.opfs.addDirectory(other)
  let refused = false
  storage.hooks.onRemoveEntry = (path) => {
    if (path !== other || refused) return
    refused = true
    throw new DOMException("its page is busy with it", "NoModificationAllowedError")
  }
  const root = await ensureStorageRoot(CONTEXT)
  expect(refused).toBe(true)
  expect(await directories()).toEqual([root.disks])
})

test("an election that never succeeds ends with the browser's error", async () => {
  storage.hooks.onGetFile = () => {
    throw new DOMException("no luck", "UnknownError")
  }
  await expect(ensureStorageRoot(CONTEXT)).rejects.toThrow("no luck")
  expect(await directories()).toEqual([])
})

test("an election gives way to storage an older page makes while it runs", async () => {
  storage.hooks.onGetDirectory = (path) => {
    if (!path.startsWith(`${DISKFS_OPFS_ROOT}-`)) return
    storage.hooks.onGetDirectory = undefined
    storage.opfs.addDirectory(DISKFS_OPFS_ROOT)
  }
  expect((await ensureStorageRoot(CONTEXT)).disks).toBe(DISKFS_OPFS_ROOT)
  expect(await directories()).toEqual([DISKFS_OPFS_ROOT])
})

test("a page that uses storage without a suffix stops a stalled election from hiding it", async () => {
  const stalled = Promise.withResolvers<void>()
  const listed = Promise.withResolvers<void>()
  let lists = 0
  const { entries } = FakeOpfsDirectory.prototype
  // The election's second listing is done, and its answer waits.
  FakeOpfsDirectory.prototype.entries = async function* () {
    const found = await Array.fromAsync(entries.call(this))
    lists += 1
    if (lists === 2) {
      listed.resolve()
      await stalled.promise
    }
    yield* found
  }
  try {
    const electing = ensureStorageRoot(CONTEXT)
    await listed.promise
    storage.opfs.addDirectory(DISKFS_OPFS_ROOT)
    const found = await findStorageRoot(CONTEXT)
    expect(found?.disks).toBe(DISKFS_OPFS_ROOT)
    stalled.resolve()
    expect((await electing).disks).toBe(DISKFS_OPFS_ROOT)
    expect(await directories()).toEqual([DISKFS_OPFS_ROOT])
  } finally {
    stalled.resolve()
    FakeOpfsDirectory.prototype.entries = entries
  }
})

/** The two directories of a root, and how each is opened. */
const HALVES = [
  ["volumes", (root: StorageRoot) => root.openDisks(true)],
  ["catalog", (root: StorageRoot) => root.openCatalog(true)],
] as const

describe.each(HALVES)("the %s directory", (half, open) => {
  const name = half === "volumes" ? DISKFS_OPFS_ROOT : WORKSPACE_CATALOG_DIR
  const other = half === "volumes" ? WORKSPACE_CATALOG_DIR : DISKFS_OPFS_ROOT

  test("is not made again once a clear removed it, with or without a suffix", async () => {
    for (const plain of [[], [name], [name, other]]) {
      storage.opfs.clearBucket()
      for (const dir of plain) storage.opfs.addDirectory(dir)
      const root = await ensureStorageRoot(CONTEXT)
      storage.opfs.clearFiles()
      await expect(open(root)).rejects.toThrow("not found")
      expect(await directories()).toEqual([])
    }
  })

  test("opens without a suffix when the other one was never made", async () => {
    storage.opfs.addDirectory(name)
    await open(await ensureStorageRoot(CONTEXT))
    expect(await directories()).toEqual([name])
  })

  test("is made beside the other one without a suffix, unless a clear removed that", async () => {
    storage.opfs.addDirectory(other)
    await open(await ensureStorageRoot(CONTEXT))
    expect(await directories()).toEqual([name, other].toSorted())

    storage.opfs.clearBucket()
    storage.opfs.addDirectory(other)
    const root = await ensureStorageRoot(CONTEXT)
    storage.opfs.clearFiles()
    await expect(open(root)).rejects.toThrow("not found")
    expect(await directories()).toEqual([])
  })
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
