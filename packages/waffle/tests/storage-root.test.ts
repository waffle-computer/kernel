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
import { breakOrigin } from "./fixtures/cleared-origin.js"
import { FakeOpfsDirectory } from "../../../tools/waffle-sim/origin/opfs.ts"

const CONTEXT = "test storage"
const SUFFIXED = /^waffle-disks-[0-9a-f-]{36}$/

let storage: FakeBrowserStorage
beforeEach(() => {
  storage = installFakeBrowserStorage({ empty: true })
})
afterEach(() => storage.retire())

async function directories(): Promise<string[]> {
  const names: string[] = []
  for await (const { name } of storage.opfs.values()) names.push(name)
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

test.each([
  ["the search for a root", 1, findStorageRoot],
  ["an election's first listing", 1, ensureStorageRoot],
  ["an election's second listing", 2, ensureStorageRoot],
] as const)(
  "a clear during %s ends that attempt without probing the new page",
  async (_, nth, find) => {
    let lists = 0
    storage.hooks.onList = () => {
      if (++lists !== nth) return
      storage.opfs.clearBucket()
      storage.opfs.addDirectory("new-page")
    }
    await expect(find(CONTEXT)).rejects.toMatchObject({
      code: VfsErrorCode.IoError,
      detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
    })
    expect(lists).toBe(nth)
    expect(storage.opfs.originBroken).toBe(false)
    expect((await ensureStorageRoot(CONTEXT)).disks).toMatch(SUFFIXED)
  },
)

test("repeated stale listings never turn into a request to clear working storage", async () => {
  let lists = 0
  storage.hooks.onList = () => {
    if (++lists % 2 === 0) return
    storage.opfs.clearBucket()
    storage.opfs.addDirectory("new-page")
  }
  for (let round = 0; round < 3; round++) {
    const failed = await ensureStorageRoot(CONTEXT).catch((error: unknown) => error)
    expect(failed).toMatchObject({ code: VfsErrorCode.IoError })
    expect(await directories()).toEqual(["new-page"])
    expect(storage.opfs.originBroken).toBe(false)
  }
  expect(lists).toBe(6)
})

test("a broken site is reported from the failed listing alone", async () => {
  await breakOrigin(storage)
  let lists = 0
  storage.hooks.onList = () => {
    lists++
  }
  for (const find of [findStorageRoot, ensureStorageRoot])
    await expect(find(CONTEXT)).rejects.toMatchObject({
      code: VfsErrorCode.StorageRestartRequired,
      detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
    })
  expect(lists).toBe(2)
})

test("a repair before the root comparison leaves the next open usable", async () => {
  await breakOrigin(storage)
  let calls = 0
  storage.setGetDirectory(async () => {
    if (++calls === 2) storage.opfs.clearBucket()
    return storage.opfs.handle()
  })
  await expect(ensureStorageRoot(CONTEXT)).rejects.toMatchObject({ code: VfsErrorCode.IoError })
  expect((await ensureStorageRoot(CONTEXT)).disks).toMatch(SUFFIXED)
})

test("an inconclusive comparison preserves the original I/O failure", async () => {
  await breakOrigin(storage)
  let calls = 0
  storage.setGetDirectory(async () => {
    if (++calls > 1) throw new DOMException("cannot check", "SecurityError")
    return storage.opfs.handle()
  })
  await expect(findStorageRoot(CONTEXT)).rejects.toMatchObject({
    code: VfsErrorCode.IoError,
    detail: { name: "InvalidStateError", file: DISKFS_OPFS_ROOT },
  })
})

test("a refused create after a successful listing does not diagnose the site", async () => {
  let refused = 0
  storage.hooks.onGetDirectory = (_, create) => {
    if (!create) return
    refused += 1
    throw new DOMException("the disk failed", "InvalidStateError")
  }
  await expect(ensureStorageRoot(CONTEXT)).rejects.toMatchObject({
    code: VfsErrorCode.IoError,
    detail: { name: "InvalidStateError", message: "the disk failed" },
  })
  expect(refused).toBe(1)
})

test("a failed removal never probes or cleans up through the invalid root", async () => {
  const other = `${DISKFS_OPFS_ROOT}-other`
  storage.opfs.addDirectory(other)
  let failed = false
  const lookups: string[] = []
  storage.hooks.onRemoveEntry = (path) => {
    if (path !== other) return
    failed = true
    throw new DOMException("cleared during removal", "InvalidStateError")
  }
  storage.hooks.onGetDirectory = (path) => {
    if (failed) lookups.push(path)
  }
  storage.hooks.onList = (path) => {
    if (failed) lookups.push(path)
  }
  await expect(ensureStorageRoot(CONTEXT)).rejects.toMatchObject({ code: VfsErrorCode.IoError })
  expect(failed).toBe(true)
  expect(lookups).toEqual([])
  storage.hooks.onRemoveEntry = undefined
  const elected = await ensureStorageRoot(CONTEXT)
  expect(await directories()).toEqual([elected.disks])
})

test("a missing sibling does not trigger cleanup through a root replaced by a clear", async () => {
  storage.opfs.addDirectory(DISKFS_OPFS_ROOT)
  const root = await ensureStorageRoot(CONTEXT)
  const lookups: string[] = []
  storage.hooks.onGetDirectory = (name, create) => {
    if (create) return
    lookups.push(name)
    if (name === root.disks) storage.opfs.clearBucket()
  }
  await expect(root.openCatalog(true)).rejects.toMatchObject({ name: "NotFoundError" })
  expect(lookups).toEqual([root.disks])
  expect(storage.opfs.originBroken).toBe(false)
})

test("a clear between the cleanup lookup and its reply prevents a stale removal", async () => {
  storage.opfs.addDirectory(DISKFS_OPFS_ROOT)
  const root = await ensureStorageRoot(CONTEXT)
  storage.opfs.clearFiles()
  let cleared = false
  storage.hooks.onGetDirectory = (name, create) => {
    if (create || name !== root.catalog) return
    // The fake finds the directory synchronously. Clear before the opener resumes.
    queueMicrotask(() => {
      storage.opfs.clearBucket()
      cleared = true
    })
  }
  const removals: string[] = []
  storage.hooks.onRemoveEntry = (name) => removals.push(name)
  await expect(root.openCatalog(true)).rejects.toMatchObject({ name: "NotFoundError" })
  expect(cleared).toBe(true)
  expect(removals).toEqual([])
  expect(storage.opfs.originBroken).toBe(false)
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
  const { values } = FakeOpfsDirectory.prototype
  // The election's second listing is done, and its answer waits.
  FakeOpfsDirectory.prototype.values = async function* () {
    const found = await Array.fromAsync(values.call(this))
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
    FakeOpfsDirectory.prototype.values = values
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
