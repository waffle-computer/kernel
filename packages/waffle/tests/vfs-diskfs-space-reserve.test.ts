import { PublicRootedHandle } from "../vfs/public/handles.js"
import { drain, Gate, observe, publish } from "./fixtures/diskfs-publication.js"
import { expect, jest, setDefaultTimeout, test } from "bun:test"
import { DiskfsDriver, EXTENT_STATE_RECLAIMING } from "../vfs/diskfs/index.js"
import { DiskfsAllocator } from "../vfs/diskfs/allocator.js"
import { BLOCKS_PER_EXTENT } from "../vfs/diskfs/format.js"
import { CommitRoom, type CommitRoomHost } from "../vfs/diskfs/commit/commit-room.js"
import { RESERVE_BYTES, SpaceReserve } from "../vfs/diskfs/commit/space-reserve.js"
import { Errno, VfsEngine, VfsErrnoError } from "../vfs/index.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import type { VfsRootedFilesystem } from "../vfs/rooted.js"
import { SiteDisk, accepted, noRoom } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * A volume holds some of its site's room back, so that deleting saved files frees their space though
 * the site is full and other writes wait. `vfs-diskfs-space-reserve-random.test.ts` tries the same
 * in many orders.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const FULL_RESERVE = RESERVE_BYTES / BLOCK_SIZE
/** Whole extents, which go back to the site once the file is gone. */
const SAVED = 3 * BLOCKS_PER_EXTENT
const WAITING = 100
/** The reserve grows and shrinks by whole steps of this many blocks. */
const STEP = 16
/** As much as fits only in the reserve. */
const MOST_WAITING = FULL_RESERVE - 2 * WAITING
/** Enough to cover a whole sync. */
const MOST_READS = 20_000
/** What any commit of a few files and the collection after it write for the volume itself. */
const FEW_RECORDS = 100
const dec = new TextDecoder()

interface Volume {
  readonly engine: VfsEngine
  readonly disk: SiteDisk
  readonly driver: DiskfsDriver
  readonly root: VfsRootedFilesystem
  close(): Promise<void>
}

/** Makes a volume read its trees from disk each time. */
const NO_CACHE = { nodeCacheLimit: 1, dataCacheLimit: 1 }

async function open(disk: SiteDisk, caches: Partial<typeof NO_CACHE> = {}): Promise<Volume> {
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, ...caches })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  const close = async () => {
    await root.close()
    await driver.release()
  }
  return { engine, disk, driver, root, close }
}

async function write(root: VfsRootedFilesystem, name: string, blocks: number): Promise<void> {
  const file = await root.open(name, { access: "readwrite", create: true })
  await file.write(new Uint8Array(blocks * BLOCK_SIZE).fill(7), { offset: 0n })
  await file.close()
}

async function names(root: VfsRootedFilesystem): Promise<string[]> {
  const found: string[] = []
  for await (const page of root.readdir(".")) {
    for (const entry of page) found.push(dec.decode(entry.name))
  }
  return found.toSorted()
}

async function savedNames(disk: SiteDisk): Promise<string[]> {
  const again = await open(disk.cloneAfterCrash())
  const found = await names(again.root)
  await again.close()
  return found
}

/**
 * A volume that holds its reserve, a large saved file and a `small` one, on a site with `room`
 * blocks left.
 */
async function openReserving(room: number, small?: string): Promise<Volume> {
  const disk = new SiteDisk(true)
  const volume = await open(disk)
  await write(volume.root, "saved", SAVED)
  if (small) await write(volume.root, small, 1)
  await volume.root.sync()
  expect(disk.reserved).toBe(FULL_RESERVE)
  disk.held.length = 0
  disk.blocks = disk.used + room
  return volume
}

/** Leave without saving, as a closed tab does, and open the volume again. */
function crash({ driver, disk }: Volume): Promise<Volume> {
  driver.relinquish()
  return open(disk.cloneAfterCrash())
}

/** Deleting the large file still frees room for what waits, and for `more` blocks. */
async function expectReserveWorks({ root, disk }: Volume, more = 0): Promise<void> {
  if (more > 0) await accepted(write(root, "probe", more))
  await root.unlink("saved")
  await root.sync()
  expect(await savedNames(disk)).toEqual(await names(root))
  expect(disk.reserved).toBeGreaterThan(FULL_RESERVE - FEW_RECORDS)
}

test("deleting a saved file frees its space while other writes wait for room", async () => {
  const { root, disk, close } = await openReserving(20)
  await write(root, "waiting", WAITING)
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.held).toEqual([])

  await root.unlink("saved")
  await root.sync()
  expect(await savedNames(disk)).toEqual(["waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await write(root, "more", SAVED - BLOCKS_PER_EXTENT)
  await root.sync()
  expect(await savedNames(disk)).toEqual(["more", "waiting"])
  await close()
})

test("a saved file deleted before the first commit that finds no room frees its space", async () => {
  const { root, disk, close } = await openReserving(20)
  await write(root, "waiting", WAITING)
  await root.unlink("saved")
  await root.sync()
  expect(await savedNames(disk)).toEqual(["waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await close()
})

test("a write that does not fit never takes the room held for a delete", async () => {
  const { root, disk, close } = await openReserving(20)
  await write(root, "waiting", WAITING)
  await write(root, "also", WAITING)
  expect(await accepted(root.sync())).toBe(false)
  // This file was never saved, so deleting it gives the site nothing back.
  await root.unlink("also")
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.held).toEqual([])
  await close().catch(() => undefined)
})

test("a delete that frees less than what waits keeps everything, and the reserve", async () => {
  const { root, disk, close } = await openReserving(20)
  await write(root, "waiting", FULL_RESERVE + SAVED)
  expect(await accepted(root.sync())).toBe(false)
  await root.unlink("saved")
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.held).toEqual([])
  expect(await savedNames(disk)).toEqual(["saved"])
  expect(await names(root)).toEqual(["waiting"])

  // What is missing becomes free elsewhere on the site.
  disk.blocks += SAVED + 4 * WAITING
  await root.sync()
  expect(await savedNames(disk)).toEqual(["waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await close()
})

test("deleting a small saved file does not spend the reserve on what waits", async () => {
  const volume = await openReserving(20, "small")
  const { root, disk, close } = volume
  await write(root, "waiting", MOST_WAITING)
  expect(await accepted(root.sync())).toBe(false)
  await root.unlink("small")
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.reserved).toBe(FULL_RESERVE)
  await expectReserveWorks(volume)
  await close()
})

test("deleting a file that was saved only in part counts only for that part", async () => {
  const volume = await openReserving(20, "part")
  const { root, disk, close } = volume
  await write(root, "part", 10 * WAITING)
  await root.unlink("part")
  await write(root, "waiting", WAITING / 2)
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.reserved).toBe(FULL_RESERVE)
  await expectReserveWorks(volume)
  await close()
})

test("a delete that frees one block still has room for the tree pages it changes", async () => {
  const volume = await openReserving(0, "small")
  const { root, disk, close } = volume
  await root.unlink("small")
  await root.sync()
  expect(await savedNames(disk)).toEqual(["saved"])
  expect(disk.reserved).toBeGreaterThan(FULL_RESERVE - WAITING)
  await expectReserveWorks(volume)
  await close()
})

test("what waits may take all of the reserve but what the volume's records need", async () => {
  const { root, disk, close } = await openReserving(0)
  let blocks = FULL_RESERVE
  await write(root, "waiting", blocks)
  const waiting = await root.open("waiting", { access: "readwrite" })
  await root.unlink("saved")
  while (blocks > 0 && !(await accepted(root.sync())))
    await waiting.truncate(BigInt(--blocks * BLOCK_SIZE))
  expect(blocks).toBeGreaterThan(FULL_RESERVE - 2 * FEW_RECORDS)
  expect(await savedNames(disk)).toEqual(["waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await waiting.close()
  await close()
})

test.each([300, 20])(
  "saves by rename beside %i new blocks leave the room of the reserve",
  async (blocks) => {
    const volume = await openReserving(2_000, "config")
    const { root, close } = volume
    const saveBoth = async (step: number) => {
      await write(root, `new${step}`, blocks)
      await write(root, "config.new", 1)
      await root.rename("config.new", "config")
      await root.sync()
    }
    let step = 0
    while (step < 1_000 && (await accepted(saveBoth(step)))) step++
    expect(step).toBeLessThan(1_000)
    await expectReserveWorks(volume, MOST_WAITING - 2 * blocks)
    await close()
  },
)

test("replacing a file that stays open never takes the room deletes need", async () => {
  const { root, disk, close } = await openReserving(Number.POSITIVE_INFINITY)
  await write(root, "config", WAITING)
  await root.sync()
  disk.blocks = disk.used
  const revisions = []
  for (let step = 0; step < 200; step++) {
    revisions.push(await root.openRevision("config"))
    const replaced = async () => {
      await write(root, "config.new", WAITING)
      await root.rename("config.new", "config")
      await root.sync()
    }
    if (!(await accepted(replaced()))) break
  }
  expect(disk.reserved).toBeGreaterThan(FULL_RESERVE - FEW_RECORDS)
  // Each open revision also holds what the volume had saved by then.
  for (const revision of revisions) await revision.close()
  await root.unlink("saved")
  await root.sync()
  expect(await savedNames(disk)).toEqual(await names(root))
  await close()
})

test("a delete that landed before the writes that need its space still frees it", async () => {
  const { root, disk, close } = await openReserving(WAITING)
  await root.unlink("saved")
  await root.sync()
  await write(root, "waiting", 10 * WAITING)
  await root.sync()
  expect(await savedNames(disk)).toEqual(["waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await close()
})

test.each([
  { end: "a crash", reopen: crash },
  {
    end: "a close",
    reopen: async ({ close, disk }: Volume) => {
      await close()
      return open(disk.cloneAfterCrash())
    },
  },
])("a delete that landed before $end frees its space for later writes", async ({ reopen }) => {
  const before = await openReserving(WAITING)
  await before.root.unlink("saved")
  await before.root.sync()
  const { root, disk, close } = await reopen(before)
  await write(root, "waiting", MOST_WAITING)
  await root.sync()
  expect(await savedNames(disk)).toEqual(["waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await close()
})

/** How a commit's collection ends early: after that many more roots, with or without the program. */
const ENDS = {
  "a crash": { roots: 1, crashes: true },
  "a crash in the collection": { roots: 2, crashes: true },
  "a failed collection": { roots: 1, crashes: false },
} as const

/** The volume after a delete used the reserve for what waits, and nothing was collected yet. */
async function openUncollected(end: keyof typeof ENDS): Promise<Volume> {
  const { crashes } = ENDS[end]
  let { roots } = ENDS[end]
  const volume = await openReserving(Number.POSITIVE_INFINITY)
  const { root, disk } = volume
  await write(root, "also saved", SAVED)
  await root.sync()
  disk.blocks = disk.used
  await write(root, "waiting", FULL_RESERVE - WAITING - WAITING / 2)
  await root.unlink("saved")
  let image: SiteDisk | undefined
  disk.onPublished = () => {
    if (--roots > 0) return
    disk.onPublished = undefined
    image = disk.cloneAfterCrash()
    disk.onWrite = () => {
      throw noRoom()
    }
  }
  await root.sync()
  disk.onWrite = undefined
  if (!crashes) return volume
  volume.driver.relinquish()
  return open(image!)
}

test.each(Object.keys(ENDS) as (keyof typeof ENDS)[])(
  "after %s, what a commit left is collected before the next write",
  async (end) => {
    const { root, disk, close } = await openUncollected(end)
    expect(disk.reserved).toBeLessThan(2 * WAITING)
    await write(root, "more", 2 * WAITING)
    await root.sync()
    expect(await savedNames(disk)).toEqual(["also saved", "more", "waiting"])
    expect(disk.reserved).toBe(FULL_RESERVE)
    await close()
  },
)

test("a volume opens and takes writes also when it cannot be collected", async () => {
  const { root, disk, driver } = await openUncollected("a crash")
  disk.onWrite = () => {
    throw noRoom()
  }
  await write(root, "more", 1)
  expect(await names(root)).toEqual(["also saved", "more", "waiting"])
  disk.onWrite = undefined
  await root.sync()
  expect(await savedNames(disk)).toEqual(["also saved", "more", "waiting"])
  driver.relinquish()
})

/** A volume of 1,000 blocks that takes what the site has for its reserve. */
function roomOn(site: number, changes: Partial<CommitRoomHost>, borrowed = 0): CommitRoom {
  const disk = new SiteDisk(true)
  disk.blocks = site
  const unused = () => {
    throw new Error("The test does not expect this")
  }
  const host: CommitRoomHost = {
    workingFiles: () => ({ length: 1_000, free: 0 }),
    blocksOnDisk: () => 1_000,
    measureFiles: async () => {},
    freeBlocksOnDisk: () => 0,
    saved: unused,
    findSaved: unused,
    countHeld: unused,
    compare: unused,
    hasUncommittedWork: () => false,
    canCollect: () => true,
    collect: unused,
    ...changes,
  }
  return new CommitRoom(host, SpaceReserve.of(disk)!, borrowed)
}

test.each([
  { onDisk: FULL_RESERVE, enough: true },
  { onDisk: 0, enough: false },
])(
  "free blocks are room only where the files have them: $onDisk on the disk",
  async ({ onDisk, enough }) => {
    const saved = { ...new DiskfsAllocator().captureSnapshot(), allocatedBlocks: 1_000n }
    const room = roomOn(WAITING, {
      workingFiles: () => ({ length: 2 * FULL_RESERVE, free: FULL_RESERVE }),
      freeBlocksOnDisk: () => onDisk,
      saved: () => saved,
    })
    expect(await accepted(room.requireRoom())).toBe(enough)
  },
)

test.each([
  { room: 16, collections: 0 },
  { room: 64, collections: 1 },
])(
  "an owed collection runs only where it fits: $room blocks left",
  async ({ room, collections }) => {
    const collect = jest.fn(async () => {})
    const owed = roomOn(room, { collect }, 1_000)
    expect(owed.owesCollection).toBe(true)
    await owed.settleEarlier()
    expect(collect).toHaveBeenCalledTimes(collections)
    expect(owed.owesCollection).toBe(false)
  },
)

test("a volume that holds its reserve does nothing more when it is opened again", async () => {
  const { root, disk, close } = await openReserving(WAITING, "small")
  await root.unlink("small")
  await root.sync()
  await close()
  const again = disk.cloneAfterCrash()
  let requests = 0
  let published = 0
  again.onReserve = () => void requests++
  again.onPublished = () => void published++
  const volume = await open(again)
  expect(requests).toBe(0)
  await write(volume.root, "more", 1)
  expect(requests).toBe(0)
  // The first commit has to know how long the reserve is.
  await volume.root.sync()
  expect({ requests, published }).toEqual({ requests: 1, published: 1 })
  expect(again.measurements).toBe(0)
  await volume.close()
})

test("an empty extent that could not be removed is no room, and the next collection removes it", async () => {
  const { root, disk, driver, close } = await openReserving(WAITING, "small")
  disk.onReclaim = () => {
    throw new VfsErrnoError(Errno.EIO, "busy")
  }
  await root.unlink("saved")
  await root.sync()
  await driver.rotateFallbackSlot()
  await expect(driver.collectGarbage()).rejects.toThrow("busy")
  const halfRemoved = () =>
    driver.listExtentStates().filter(({ state }) => state === EXTENT_STATE_RECLAIMING).length
  expect(halfRemoved()).toBeGreaterThan(0)

  let landed = 0
  do await write(root, `new${landed}`, WAITING / 2)
  while ((await accepted(root.sync())) && ++landed < WAITING)
  expect(disk.reserved).toBeGreaterThan(FULL_RESERVE - FEW_RECORDS)

  await root.unlink(`new${landed}`)
  await root.sync()
  disk.onReclaim = undefined
  await driver.collectGarbage()
  expect(halfRemoved()).toBe(0)
  expect(disk.free).toBeGreaterThan(BLOCKS_PER_EXTENT)
  await close()
})

test("a failed request for extra room leaves the existing reserve available for a delete", async () => {
  const volume = await openReserving(0, "small")
  const { disk, root, close } = volume
  await write(root, "waiting", WAITING)
  disk.onReserve = () => {
    disk.onReserve = undefined
    throw new VfsErrnoError(Errno.EIO, "Cannot extend the file")
  }
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.onReserve).toBeUndefined()
  await expectReserveWorks(volume)
  await close()
})

test("a volume whose reserve cannot be opened goes on saving, and asks again later", async () => {
  jest.useFakeTimers()
  try {
    const before = await openReserving(Number.POSITIVE_INFINITY, "small")
    const { root, disk, close } = await crash(before)
    let requests = 0
    disk.onReserve = () => {
      requests++
      throw new VfsErrnoError(Errno.EIO, "unreadable")
    }
    for (let file = 0; file < WAITING; file++) {
      await write(root, `new${file}`, 1)
      await root.sync()
    }
    expect(requests).toBeLessThan(WAITING / 10)
    expect((await savedNames(disk)).length).toBe(WAITING + 2)
    disk.onReserve = undefined
    disk.reserved = 0
    jest.advanceTimersByTime(1_000)
    await root.sync()
    await root.chmod("small", 0o600)
    await root.sync()
    expect(disk.reserved).toBe(FULL_RESERVE)
    await close()
  } finally {
    jest.useRealTimers()
  }
})

test("closing a volume while writes wait frees what was deleted", async () => {
  const before = await openReserving(0, "small")
  await write(before.root, "waiting", MOST_WAITING)
  await before.root.unlink("saved")
  await before.close()
  const volume = await open(before.disk.cloneAfterCrash())
  expect(volume.disk.reserved).toBe(FULL_RESERVE)
  volume.disk.blocks = volume.disk.used
  await write(volume.root, "more", WAITING)
  await volume.root.unlink("waiting")
  await volume.root.sync()
  expect(await savedNames(volume.disk)).toEqual(["more", "small"])
  await volume.close()
})

test("a rooted publication repays its reserve before the next volume mutation", async () => {
  const { engine, driver, root, disk, close } = await openReserving(0)
  const handle = new PublicRootedHandle(Symbol(), engine, root, driver, new Map())
  const freezing = new Gate()
  const collecting = new Gate()
  const gates = [freezing, collecting]
  try {
    await write(root, "waiting", MOST_WAITING)
    await root.unlink("saved")
    disk.beforePublish = async () => gates.shift()?.wait()
    const publication = observe(handle.replaceSymlink("link", "waiting", publish))
    await freezing.entered.promise
    expect(disk.reserved).toBeLessThan(FULL_RESERVE)
    const stage = observe(driver.openFileStage())
    await drain()
    expect(stage.done()).toBe(false)
    freezing.release.resolve()
    await collecting.entered.promise
    expect(stage.done()).toBe(false)
    expect(publication.done()).toBe(false)
    collecting.release.resolve()
    await publication.work
    const accepted = await stage.work
    expect(disk.reserved).toBe(FULL_RESERVE)
    await driver.abortFileStage(accepted)
    expect(await savedNames(disk)).toEqual(["link", "waiting"])
  } finally {
    freezing.release.resolve()
    collecting.release.resolve()
    await handle.close()
    await close()
  }
})

test("a file deleted while its first commit lands frees its space", async () => {
  const { root, disk, close } = await openReserving(Number.POSITIVE_INFINITY)
  await write(root, "fresh", SAVED)
  const publishing = Promise.withResolvers<void>()
  const landing = Promise.withResolvers<void>()
  disk.beforePublish = () => {
    disk.beforePublish = undefined
    publishing.resolve()
    return landing.promise
  }
  const saving = root.sync()
  await publishing.promise
  await root.unlink("fresh")
  landing.resolve()
  await saving
  disk.blocks = disk.used + WAITING
  await write(root, "waiting", 10 * WAITING)
  await root.sync()
  expect(await savedNames(disk)).toEqual(["saved", "waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await close()
})

/**
 * The volume opened again after its owner is gone, which left a deleted file open. The site has
 * `room` blocks left.
 */
async function reopenAfterCrash(file: string, reserved: number, room = 0): Promise<Volume> {
  const { driver, root, disk } = await openReserving(Number.POSITIVE_INFINITY, "small")
  await root.open(file, { access: "read" })
  await root.unlink(file)
  await root.sync()
  driver.relinquish()
  disk.reserved = reserved
  disk.blocks = disk.used + room
  return open(disk.cloneAfterCrash())
}

test.each([
  { site: "full", room: 0 },
  // Enough for recovery alone, which then has no need for the reserve.
  { site: "almost full", room: WAITING },
])("a crash that left a deleted file open costs no space on a site that is $site", async (site) => {
  const { root, disk, close } = await reopenAfterCrash("saved", FULL_RESERVE, site.room)
  expect(await names(root)).toEqual(["small"])
  await write(root, "waiting", MOST_WAITING)
  await root.sync()
  expect(await savedNames(disk)).toEqual(["small", "waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await close()
})

test("a full volume with little of its reserve left mounts after such a crash", async () => {
  const { root, close } = await reopenAfterCrash("small", 32)
  expect(await names(root)).toEqual(["saved"])
  await close()
})

/** Fill a site that had `room` blocks left when the volume was opened, then delete what was saved. */
async function deleteAfterFilling(reserving: boolean, room: number): Promise<boolean> {
  const before = await open(new SiteDisk(reserving))
  await write(before.root, "saved", 2 * WAITING)
  await before.root.sync()
  before.disk.reserved = 0
  before.disk.blocks = before.disk.used + room
  const { root } = await crash(before)
  for (let step = 0; step < room; step++) {
    await write(root, `new${step}`, 1)
    if (await accepted(root.sync())) continue
    await root.unlink(`new${step}`)
    break
  }
  await root.unlink("saved")
  return accepted(root.sync())
}

test("a delete finds room on every nearly full site where it would without a reserve", async () => {
  const rooms = Array.from({ length: 81 }, (_, room) => room)
  const stuck: number[] = []
  let freed = 0
  for (const room of rooms) {
    if (await deleteAfterFilling(true, room)) freed++
    else if (await deleteAfterFilling(false, room)) stuck.push(room)
  }
  expect(stuck).toEqual([])
  expect(freed).toBeGreaterThan(40)
})

test("saves that borrow the reserve and return it leave the room of it", async () => {
  const initial = await openReserving(Number.POSITIVE_INFINITY, "small")
  const { root, disk, driver } = initial
  await write(root, "gap", 5 * WAITING)
  await write(root, "part", 2 * WAITING)
  await root.sync()
  await root.unlink("gap")
  await root.sync()
  await driver.rotateFallbackSlot()
  await driver.collectGarbage()
  // The reserve came back smaller, and the rest of the room is inside the files: a full reserve's
  // worth together, so that each commit has to ask.
  const free = Number(driver.freeBlockCount)
  expect(free).toBeGreaterThan(2 * WAITING)
  disk.reserved = FULL_RESERVE - Math.ceil(free / STEP) * STEP
  disk.blocks = disk.used
  const volume = await crash(initial)
  const room = () => volume.disk.reserved + Number(volume.driver.freeBlockCount)
  const before = room()
  for (let step = 0; step < WAITING; step++) {
    await volume.root.chmod("small", step % 2 === 0 ? 0o600 : 0o644)
    await volume.root.sync()
    expect(room()).toBeGreaterThan(Math.min(before, FULL_RESERVE) - FEW_RECORDS)
  }
  await write(volume.root, "part", 2 * WAITING)
  await volume.root.sync()
  expect(room()).toBeGreaterThan(Math.min(before, FULL_RESERVE) - FEW_RECORDS)
  await volume.close()
})

test("cutting a saved file block by block never uses the reserve up", async () => {
  const volume = await openReserving(0, "small")
  const { root, disk, close } = volume
  const file = await root.open("saved", { access: "readwrite" })
  await write(root, "waiting", WAITING)
  for (let cut = 1; cut <= 3 * WAITING; cut++) {
    await file.truncate(BigInt((SAVED - cut) * BLOCK_SIZE))
    const saved = await accepted(root.sync())
    if (cut <= WAITING / 2) expect(saved).toBe(false)
  }
  await file.close()
  expect(await savedNames(disk)).toEqual(["saved", "small", "waiting"])
  // A collection can keep the cut tail for reuse inside the extent.
  expect(disk.reserved + volume.driver.freeBlocksOnDisk).toBeGreaterThan(FULL_RESERVE - FEW_RECORDS)
  await write(root, "probe", MOST_WAITING)
  await expectReserveWorks(volume)
  await close()
})

test("writes that were deleted before they were saved leave no room behind", async () => {
  const volume = await openReserving(0, "small")
  const { root, close } = volume
  await write(root, "large", 3 * FULL_RESERVE)
  expect(await accepted(root.sync())).toBe(false)
  await root.unlink("large")
  await root.chmod("small", 0o600)
  await accepted(root.sync())
  // Nothing was freed, so nothing more fits, however often it is tried.
  for (let step = 0; step < 5; step++) {
    await accepted(write(root, "waiting", MOST_WAITING))
    expect(await accepted(root.sync())).toBe(false)
  }
  await expectReserveWorks(volume)
  await close()
})

// All files share one tree of blocks, so a revision of one keeps those of the others too.
test("a delete frees nothing while a revision of any file is open", async () => {
  const { root, disk, close } = await openReserving(20, "small")
  const revision = await root.openRevision("small")
  await write(root, "waiting", WAITING)
  await root.unlink("saved")
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.held).toEqual([])
  await revision.close()
  await root.sync()
  expect(await savedNames(disk)).toEqual(["small", "waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await close()
})

test("writes beside an open revision do not use up the room of the reserve", async () => {
  const { root, disk, close } = await openReserving(Number.POSITIVE_INFINITY, "small")
  await write(root, "also saved", SAVED)
  await root.sync()
  disk.blocks = disk.used + WAITING
  const revision = await root.openRevision("small")
  await root.unlink("saved")
  await root.sync()

  let landed = 0
  do await write(root, `new${landed}`, WAITING / 2)
  while ((await accepted(root.sync())) && ++landed < WAITING)
  expect(landed).toBeLessThan(5)
  expect(disk.reserved).toBeGreaterThan(FULL_RESERVE - FEW_RECORDS)

  await revision.close()
  await root.sync()
  expect(await savedNames(disk)).toEqual(await names(root))
  expect(disk.reserved).toBe(FULL_RESERVE)
  await close()
})

/** Files that were never saved: their data, or only the records that name them. */
const UNSAVED = [
  { kind: "data", files: 0, blocks: MOST_WAITING / 2 },
  { kind: "records", files: 4_000, blocks: 1 },
]

test.each(UNSAVED)(
  "$kind of deleted unsaved files that a revision holds counts as added",
  async ({ files, blocks }) => {
    const { root, disk, close } = await openReserving(20, "small")
    await write(root, "waiting", blocks)
    for (let file = 0; file < files; file++) await write(root, `empty${file}`, 0)
    const revision = await root.openRevision("waiting")
    for (let file = 0; file < files; file++) await root.unlink(`empty${file}`)
    await root.unlink("waiting")
    await root.unlink("small")
    expect(await accepted(root.sync())).toBe(false)
    expect(disk.reserved).toBeGreaterThanOrEqual(FULL_RESERVE)
    await revision.close()
    await root.sync()
    expect(await savedNames(disk)).toEqual(["saved"])
    expect(disk.reserved).toBeGreaterThan(FULL_RESERVE - FEW_RECORDS)
    await close()
  },
)

test("an aborted stage spill cannot lend its discarded tail to another commit", async () => {
  const { disk, root, driver, close } = await openReserving(2 * WAITING, "small")
  const before = disk.used
  const stage = await driver.openFileStage()
  const chunk = new Uint8Array(3 * WAITING * BLOCK_SIZE)
  expect(await accepted(driver.appendFileStage(stage, chunk))).toBe(false)
  expect(disk.used).toBeGreaterThan(before + WAITING)
  expect(stage.size).toBe(0n)
  await driver.abortFileStage(stage)
  disk.blocks = disk.used

  // Empty files grow metadata in a different extent from the data the stage spilled.
  for (let i = 0; i < 5 * WAITING; i++) await write(root, `empty${i}`, 0)
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.reserved).toBe(FULL_RESERVE)
  await root.unlink("saved")
  await root.sync()
  expect(await savedNames(disk)).toEqual(await names(root))
  await close()
})

test.each([{ reopen: false }, { reopen: true }])(
  "a revision's unwritten tail cannot fund a save (reopen $reopen)",
  async ({ reopen }) => {
    const volume = await openReserving(WAITING, "small")
    await volume.root.unlink("saved")
    await volume.root.sync()
    await write(volume.root, "waiting", FULL_RESERVE / 2)
    // Pin the tree through another file. Pinning "waiting" itself keeps its orphan on disk.
    const revision = await volume.root.openRevision("small")
    await volume.root.unlink("waiting")
    await volume.root.sync()
    await revision.close()
    expect(volume.disk.used - volume.disk.reserved).toBeLessThan(WAITING * 2)
    volume.disk.blocks = volume.disk.used
    const { root, disk, close } = reopen ? await crash(volume) : volume
    await write(root, "more", FULL_RESERVE / 2 - WAITING)
    expect(await accepted(root.sync())).toBe(false)
    expect(await accepted(root.sync())).toBe(false)
    expect(disk.measurements).toBe(reopen ? 1 : 0)
    expect(disk.reserved).toBe(FULL_RESERVE)
    await root.unlink("more")
    await root.sync()
    expect(await savedNames(disk)).toEqual(["small"])
    await close()
  },
)

test("a collection that retries the fallback rotation traces the roots of the successful attempt", async () => {
  const { root, disk, driver, close } = await openReserving(WAITING, "small")
  await root.unlink("saved")
  await root.sync()
  await write(root, "waiting", FULL_RESERVE / 2)
  const revision = await root.openRevision("waiting")
  await root.unlink("waiting")
  await root.sync()
  disk.blocks = disk.used
  await revision.close()
  await write(root, "more", FULL_RESERVE / 2 - WAITING)
  await root.sync()
  expect(disk.reserved + driver.freeBlocksOnDisk).toBeGreaterThan(FULL_RESERVE - FEW_RECORDS)
  expect(await savedNames(disk)).toEqual(["more", "small"])
  await close()
})

/** A small file that waits further from the start than any other, so it is sure to move. */
const LAST = "last"

/** Files that wait, with more than a whole reserve of deleted ones between them. */
async function writeWithGaps(root: VfsRootedFilesystem): Promise<string[]> {
  const kept: string[] = []
  for (let index = 0; index < 6; index++) {
    await write(root, `gone${index}`, 15 * WAITING)
    await write(root, `kept${index}`, 4 * WAITING)
    kept.push(`kept${index}`)
  }
  await write(root, LAST, 1)
  expect(await accepted(root.sync())).toBe(false)
  for (let index = 0; index < 6; index++) await root.unlink(`gone${index}`)
  return kept.concat(LAST)
}

async function expectKept(root: VfsRootedFilesystem, name: string): Promise<void> {
  const { bytes } = await root.readFile(name, { maxBytes: SAVED * BLOCK_SIZE })
  const blocks = name === LAST ? 1 : 4 * WAITING
  expect(bytes).toEqual(new Uint8Array(blocks * BLOCK_SIZE).fill(7))
}

/** Moving the blocks that wait changes nothing for a revision, whether it was opened before or after. */
async function moveUnderRevisions(root: VfsRootedFilesystem): Promise<string[]> {
  const earlier = await root.openRevision("small")
  const kept = await writeWithGaps(root)
  const later = await root.openRevision(kept[0]!)
  expect(await accepted(root.sync())).toBe(false)
  for (const revision of [earlier, later]) {
    const bytes = new Uint8Array(BLOCK_SIZE)
    await revision.read(bytes, 0n)
    expect(bytes).toEqual(new Uint8Array(BLOCK_SIZE).fill(7))
    await revision.close()
  }
  return kept
}

test.each([
  { kind: "no revision", write: writeWithGaps },
  { kind: "revisions", write: moveUnderRevisions },
])("what waits takes the place of deleted writes, with $kind open", async ({ write }) => {
  const { root, disk, close } = await openReserving(0, "small")
  const kept = await write(root)
  await root.unlink("saved")
  await root.sync()

  const { root: again, close: closeAgain } = await open(disk.cloneAfterCrash())
  expect(await names(again)).toEqual(kept.concat("small"))
  for (const name of kept) await expectKept(again, name)
  await closeAgain()
  await close()
})

test("reads that start while waiting blocks move see what was written", async () => {
  const { root, close } = await openReserving(0)
  const name = (await writeWithGaps(root)).at(-2)!
  const file = await root.open(name, { access: "read" })
  const written = new Uint8Array(4 * WAITING * BLOCK_SIZE).fill(7)
  const read = async () => {
    const bytes = new Uint8Array(written.byteLength)
    await file.read(bytes, { offset: 0n })
    expect(bytes).toEqual(written)
  }
  await root.unlink("saved")
  let syncing = true
  const synced = root.sync().finally(() => (syncing = false))
  const reads: Promise<void>[] = []
  while (syncing && reads.length < MOST_READS) {
    reads.push(read())
    for (let turn = 0; turn < 50; turn++) await Promise.resolve()
  }
  await synced
  await Promise.all(reads)
  await file.close()
  expect(reads.length).toBeGreaterThan(1)
  expect(reads.length).toBeLessThan(MOST_READS)
  await close()
})

test("a delete needs no new room while there are free blocks, whatever came before", async () => {
  const { root, disk, driver, close } = await openReserving(Number.POSITIVE_INFINITY, "small")
  for (let index = 0; index < 2 * WAITING; index++) await write(root, `f${index}`, 1)
  await root.sync()
  for (let index = 0; index < 2 * WAITING; index += 2) await root.unlink(`f${index}`)
  await root.sync()
  // The state with those files stays readable until another commit replaces it.
  await root.chmod("small", 0o640)
  await root.sync()
  await driver.collectGarbage()
  let checked = 0
  for (let step = 0; step < 30; step++) {
    await root.chmod("small", step % 2 === 0 ? 0o600 : 0o644)
    await root.sync()
    const full = disk.cloneAfterCrash()
    full.reserved = 0
    full.blocks = full.used
    const again = await open(full)
    if (again.driver.freeBlockCount >= BigInt(WAITING / 2)) {
      checked++
      await again.root.unlink("small")
      await again.root.sync()
    }
    again.driver.relinquish()
  }
  expect(checked).toBeGreaterThan(10)
  await close()
})

test("a delete whose tree pages need another extent file works on a full site", async () => {
  const { root, disk, driver, close } = await openReserving(Number.POSITIVE_INFINITY, "small")
  // What waits needs more than the pages that could be collected, and fits in the reserve.
  const waiting = BLOCKS_PER_EXTENT - 2 * WAITING
  let checked = 0
  // Nothing is collected, so tree pages fill their first extent.
  for (let step = 0; step < BLOCKS_PER_EXTENT; step++) {
    await root.chmod("small", step % 2 === 0 ? 0o600 : 0o644)
    await root.sync()
    const pages = Number(driver.currentAllocatedBlocks) - SAVED - 1
    if (pages > BLOCKS_PER_EXTENT + WAITING) break
    if (pages < BLOCKS_PER_EXTENT - WAITING / 2) continue
    checked++
    const full = disk.cloneAfterCrash()
    full.reserved = waiting + 2 * WAITING
    full.blocks = full.used
    const again = await open(full)
    await write(again.root, "waiting", waiting)
    expect(await accepted(again.root.sync())).toBe(false)
    await again.root.unlink("saved")
    await again.root.sync()
    expect(await savedNames(full)).toEqual(["small", "waiting"])
    again.driver.relinquish()
  }
  expect(checked).toBeGreaterThan(5)
  await close()
})

/** More than the volume keeps in its caches. */
const MANY = 5_000

test("removing more files than the volume has in memory frees all they held", async () => {
  const disk = new SiteDisk(true)
  const { root, close } = await open(disk)
  for (let index = 0; index < MANY; index++) await write(root, `f${index}`, 1)
  await root.sync()
  disk.blocks = disk.used
  await write(root, "waiting", FULL_RESERVE / 2)
  expect(await accepted(root.sync())).toBe(false)
  for (let index = 0; index < MANY; index++) await root.unlink(`f${index}`)
  await root.sync()
  expect(await savedNames(disk)).toEqual(["waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await close()
})

test("a commit that fails again reads only what differs from the saved state", async () => {
  const disk = new SiteDisk(true)
  const { root, driver } = await open(disk, NO_CACHE)
  for (let index = 0; index < MANY; index++) await write(root, `f${index}`, 1)
  await root.sync()
  disk.blocks = disk.used
  await write(root, "waiting", 2 * FULL_RESERVE)
  let reads = 0
  disk.onRead = () => void reads++
  expect(await accepted(root.sync())).toBe(false)
  const first = reads
  reads = 0
  expect(await accepted(root.sync())).toBe(false)
  expect(first).toBeGreaterThan(200)
  expect(reads).toBeLessThan(20)
  driver.relinquish()
})

test.each([
  { kind: "a read error", failure: () => new Error("unreadable") },
  { kind: "a lack of memory", failure: () => new RangeError("Array buffer allocation failed") },
])("$kind while the trees are compared leaves the reserve alone", async ({ failure }) => {
  const saved = await openReserving(0, "small")
  await saved.close()
  const { root, disk, driver } = await open(saved.disk.cloneAfterCrash(), NO_CACHE)
  await write(root, "waiting", WAITING)
  await root.unlink("saved")
  const { reserved } = disk
  let failures = 0
  // Only comparing the trees reads them, and the cause of the commit's failure is the full site.
  disk.onRead = () => {
    failures++
    throw failure()
  }
  await expect(root.sync()).rejects.toMatchObject({ errno: Errno.ENOSPC })
  expect(failures).toBeGreaterThan(0)
  expect(Math.min(...disk.held, disk.reserved)).toBe(reserved)
  disk.onRead = undefined
  driver.relinquish()
})

test("a volume with less room than the reserve holds the part that fits", async () => {
  const disk = new SiteDisk(true)
  const reserve = SpaceReserve.of(disk)!
  disk.blocks = (FULL_RESERVE / 16) * 5 + 1
  await reserve.take()
  expect(disk.reserved).toBe((FULL_RESERVE / 16) * 5)
  disk.blocks = FULL_RESERVE
  await reserve.take()
  expect(disk.reserved).toBe(FULL_RESERVE)
  expect(reserve.wanting).toBe(false)
  disk.blocks = 1
  await reserve.keepOnly(0)
  expect(await reserve.take()).toBe(false)
  expect(await reserve.blocks()).toBe(0)
  expect(reserve.wanting).toBe(true)
})

test("storage that shares its room with nobody holds nothing back", () => {
  expect(SpaceReserve.of(new SiteDisk(false))).toBeUndefined()
})

const SECONDS = 600

test("a site that stays full is asked for room ever less often", async () => {
  jest.useFakeTimers()
  try {
    const before = await openReserving(Number.POSITIVE_INFINITY, "small")
    const touch = async ({ root }: Volume, second: number) => {
      await root.chmod("small", second % 2 === 0 ? 0o600 : 0o644)
      await root.sync()
    }
    // Leaves free blocks for the commits below, which then never need the reserve.
    for (let second = 0; second < WAITING; second++) await touch(before, second)
    before.disk.reserved = FULL_RESERVE / 2
    before.disk.blocks = before.disk.used
    const volume = await crash(before)
    await volume.driver.collectGarbage()
    volume.disk.refused = 0
    for (let second = 0; second < SECONDS; second++) {
      await touch(volume, second)
      jest.advanceTimersByTime(1_000)
    }
    expect(volume.disk.refused).toBeGreaterThan(0)
    expect(volume.disk.refused).toBeLessThan(SECONDS)
    volume.driver.relinquish()
  } finally {
    jest.useRealTimers()
  }
})

test("a volume that lost its storage leaves no timer behind", async () => {
  jest.useFakeTimers()
  try {
    const { root, disk, driver } = await openReserving(0, "small")
    // A large delete asks for a collection, and a reserve that is short asks for room later.
    disk.reserved = FULL_RESERVE / 2
    await root.unlink("saved")
    await root.sync()
    expect(jest.getTimerCount()).toBeGreaterThan(0)
    driver.relinquish()
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    jest.useRealTimers()
  }
})
