import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { decodeSuperblockSlot, OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js"
import { Errno } from "../vfs/errno.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import type { FakeOpfsDirectory } from "../../../tools/waffle-sim/origin/opfs.ts"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { volumeDir } from "./fixtures/cleared-origin.js"
import { openOpfsVolume } from "./fixtures/opfs-volume.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/*
 * The first start of a named root formats its volume. A start that stops on the way must not keep
 * the site from ever opening it again, and nothing that a finished volume can turn into may be
 * formatted: that would erase what it held.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)
const NAME = "home"
const FILE = "/kept.txt"
const EXTENT = opfsExtentFileName(0)
const CORRUPT = { code: VfsErrorCode.CorruptDisk }

/** The writes to `meta` of a first format, in order: each is flushed before the next one. */
const FormatWrite = { MARKER: 0, SUPERBLOCK: 1, TOKEN: 2 } as const
const FORMAT_WRITES = 3

/** Bytes a browser or a crash keeps of a superblock: around its header, its CRC and its ends. */
const KEPT_OF_SLOT = [0, 1, 8, 95, 96, 100, 512, 2048, 4091, 4092, 4093, 4095, 4096]
const KEPT_OF_RECORD = [0, 1, 8, 15, 16]

interface MetaWrite {
  readonly at: number
  readonly bytes: Uint8Array
}

/** How much of the write number `index` to `meta` the browser keeps; all of it if undefined. */
type Keep = (index: number) => number | undefined

/** Watch the writes to `meta`, and shorten those that `keep` picks. */
function watchMeta(volume: FakeOpfsDirectory, keep: Keep = () => undefined): MetaWrite[] {
  const writes: MetaWrite[] = []
  const find = volume.getFileHandle.bind(volume)
  volume.getFileHandle = async (name, options) => {
    const file = await find(name, options)
    if (name !== DISKFS_OPFS_META) return file
    const open = file.createSyncAccessHandle.bind(file)
    file.createSyncAccessHandle = async () => {
      const handle = await open()
      const write = handle.write.bind(handle)
      handle.write = (bytes, at) => {
        const kept = keep(writes.length) ?? bytes.byteLength
        writes.push({ at: at?.at ?? 0, bytes: bytes.slice() })
        return write(bytes.subarray(0, kept), at)
      }
      return handle
    }
    return file
  }
  return writes
}

/** `meta` after the first `count` of `writes`, and `kept` bytes of the one after them. */
function metaAfter(writes: readonly MetaWrite[], count: number, kept: number): Uint8Array {
  const landed = writes.slice(0, count)
  if (kept > 0) landed.push({ at: writes[count]!.at, bytes: writes[count]!.bytes.slice(0, kept) })
  const ends = landed.map(({ at, bytes }) => at + bytes.byteLength)
  const meta = new Uint8Array(Math.max(0, ...ends))
  for (const { at, bytes } of landed) meta.set(bytes, at)
  return meta
}

/** Start the site, run `use`, and leave it in good order. */
async function visit<T>(
  use: (fs: ReturnType<typeof openOpfsVolume>["fs"]) => Promise<T>,
): Promise<T> {
  const { fs } = openOpfsVolume(cleanup, NAME)
  await fs.ready()
  const result = await use(fs)
  await fs.dispose()
  return result
}

const save = (text: string) =>
  visit(async (fs) => {
    await fs.writeFile(FILE, text)
    await fs.sync()
  })
const load = () => visit(async (fs) => new TextDecoder().decode(await fs.readFile(FILE)))

/** The files of a volume, to put it back into the same state for each case. */
type Image = ReadonlyMap<string, Uint8Array>

function capture(volume: FakeOpfsDirectory): Image {
  const names = [DISKFS_OPFS_META, EXTENT]
  return new Map(names.map((name) => [name, volume.peekFile(name)!.slice()]))
}

async function restore(storage: ReturnType<typeof withBrowserStorage>, image: Image) {
  const root = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)
  if (root?.peekDirectory(NAME)) root.evict(NAME)
  const volume = await volumeDir(storage, NAME)
  for (const [name, bytes] of image) volume.setFile(name, bytes.slice())
  return volume
}

/** A first format that ran to its end, and every write it made to `meta`. */
async function firstFormat() {
  const storage = withBrowserStorage()
  const volume = await volumeDir(storage, NAME)
  const writes = watchMeta(volume)
  await visit(async () => {})
  return { storage, writes, extent: volume.peekFile(EXTENT)!.slice() }
}

describe("a first start that stops while it formats", () => {
  test.each([1, 100, 4095])(
    "full storage that keeps %d bytes of the first superblock fails once, not for ever",
    async (kept) => {
      const storage = withBrowserStorage()
      const volume = await volumeDir(storage, NAME)
      let full = true
      watchMeta(volume, (index) => (full && index === FormatWrite.SUPERBLOCK ? kept : undefined))
      const first = openOpfsVolume(cleanup, NAME)
      expect(await rejection(first.fs.ready())).toMatchObject({ errno: Errno.ENOSPC })
      await first.fs.dispose()

      full = false
      await save("room again")
      expect(await load()).toBe("room again")
    },
  )

  test("writes its marker, the superblock and the token, each on its own", async () => {
    const { writes } = await firstFormat()
    expect(writes.slice(0, FORMAT_WRITES).map(({ at, bytes }) => [at, bytes.byteLength])).toEqual([
      [2 * BLOCK_SIZE, OPEN_INTENT_BYTES],
      [0, BLOCK_SIZE],
      [2 * BLOCK_SIZE, OPEN_INTENT_BYTES],
    ])
    expect(writes[FormatWrite.TOKEN]!.bytes).not.toEqual(writes[FormatWrite.MARKER]!.bytes)
  })

  test.each([
    ["marker", FormatWrite.MARKER, KEPT_OF_RECORD],
    ["first superblock", FormatWrite.SUPERBLOCK, KEPT_OF_SLOT],
    ["token", FormatWrite.TOKEN, KEPT_OF_RECORD],
  ] as const)("opens again whatever is kept of its %s", async (_label, write, table) => {
    const { storage, writes, extent } = await firstFormat()
    for (const kept of table) {
      const meta = metaAfter(writes, write, kept)
      const image = new Map([[DISKFS_OPFS_META, meta]])
      // The marker is flushed before there is any extent file.
      if (write !== FormatWrite.MARKER) image.set(EXTENT, extent)
      await restore(storage, image)
      await save(`kept ${kept}`)
      expect(await load()).toBe(`kept ${kept}`)
    }
  })

  test("opens again when the marker's length was kept and its bytes were not", async () => {
    const storage = withBrowserStorage()
    const meta = new Uint8Array(2 * BLOCK_SIZE + OPEN_INTENT_BYTES)
    await restore(storage, new Map([[DISKFS_OPFS_META, meta]]))
    await save("zeros")
    expect(await load()).toBe("zeros")
  })

  test("is formatted by a start only, never by a list, an open or a removal", async () => {
    const { storage, writes, extent } = await firstFormat()
    const torn = metaAfter(writes, FormatWrite.SUPERBLOCK, 100)
    const workspaces = createBrowserWorkspacesApi()
    const { id } = await workspaces.create({ name: "listed" })
    const listed = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(id)!
    listed.setFile(DISKFS_OPFS_META, torn.slice())
    const volume = await restore(
      storage,
      new Map([
        [DISKFS_OPFS_META, torn],
        [EXTENT, extent],
      ]),
    )

    expect((await workspaces.list()).map((info) => info.id)).toEqual([id])
    expect(await rejection(workspaces.open(id))).toMatchObject(CORRUPT)
    expect(await rejection(workspaces.open(id, { writable: false }))).toMatchObject(CORRUPT)
    expect(await rejection(workspaces.remove(id))).toMatchObject(CORRUPT)
    expect(listed.peekFile(DISKFS_OPFS_META)).toEqual(torn)
    expect(volume.peekFile(DISKFS_OPFS_META)).toEqual(torn)
    await workspaces.eraseCorrupt(NAME)
    expect(storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(NAME)).toBeUndefined()
  })
})

/** What damage can make of a superblock, a torn write among them. */
const DAMAGE: readonly (readonly [string, (slot: Uint8Array) => void])[] = [
  ["zeroed", (slot) => slot.fill(0)],
  ["filled with ones", (slot) => slot.fill(0xff)],
  ["a flipped byte", (slot) => (slot[40] = slot[40]! ^ 1)],
  ["cut after 1 byte", (slot) => slot.fill(0, 1)],
  ["cut after 100 bytes", (slot) => slot.fill(0, 100)],
  ["cut after 4092 bytes", (slot) => slot.fill(0, 4092)],
]

const slotOf = (meta: Uint8Array, slot: 0 | 1) =>
  meta.subarray(slot * BLOCK_SIZE, (slot + 1) * BLOCK_SIZE)

function damaged(image: Image, slots: readonly (0 | 1)[], damage: (slot: Uint8Array) => void) {
  const meta = image.get(DISKFS_OPFS_META)!.slice()
  for (const slot of slots) damage(slotOf(meta, slot))
  return new Map(image).set(DISKFS_OPFS_META, meta)
}

/** A start refuses `image` as corrupt and leaves every byte of it. */
async function refuses(storage: ReturnType<typeof withBrowserStorage>, image: Image) {
  const volume = await restore(storage, image)
  const { fs } = openOpfsVolume(cleanup, NAME)
  expect(await rejection(fs.ready())).toMatchObject(CORRUPT)
  await fs.dispose()
  expect(capture(volume)).toEqual(new Map(image))
}

describe("a volume that finished its format is never formatted again", () => {
  test.each(DAMAGE)("not if its only superblock is %s", async (_label, damage) => {
    const { storage, writes, extent } = await firstFormat()
    // The page that formatted it ended before its next commit.
    const image = new Map([
      [DISKFS_OPFS_META, metaAfter(writes, FORMAT_WRITES, 0)],
      [EXTENT, extent],
    ])
    await refuses(storage, damaged(image, [0], damage))
    await refuses(storage, damaged(image, [0, 1], damage))
  })

  test.each(DAMAGE)("not if a superblock of a used volume is %s", async (_label, damage) => {
    const storage = withBrowserStorage()
    await save("first")
    await save("second")
    const image = capture(await volumeDir(storage, NAME))
    for (const slot of [0, 1] as const) {
      expect(decodeSuperblockSlot(slotOf(image.get(DISKFS_OPFS_META)!, slot))).toBeDefined()
      // The other superblock still opens it, at worst one commit back.
      await restore(storage, damaged(image, [slot], damage))
      expect(["first", "second"]).toContain(await load())
    }
    await refuses(storage, damaged(image, [0, 1], damage))
  })

  test.each([
    ["empty", 0],
    ["one zeroed slot long", BLOCK_SIZE],
    ["zeroed to its end", 2 * BLOCK_SIZE + OPEN_INTENT_BYTES],
  ])("not if its whole meta file is %s", async (_label, size) => {
    const storage = withBrowserStorage()
    await save("held")
    const image = capture(await volumeDir(storage, NAME))
    await refuses(storage, new Map(image).set(DISKFS_OPFS_META, new Uint8Array(size)))
  })

  test("not if it only ever opened after a format that lost its last step", async () => {
    const { storage, writes, extent } = await firstFormat()
    await restore(
      storage,
      new Map([
        [DISKFS_OPFS_META, metaAfter(writes, FormatWrite.TOKEN, 0)],
        [EXTENT, extent],
      ]),
    )
    await save("held")
    const image = capture(await volumeDir(storage, NAME))
    for (const [, damage] of DAMAGE) await refuses(storage, damaged(image, [0, 1], damage))
  })
})
