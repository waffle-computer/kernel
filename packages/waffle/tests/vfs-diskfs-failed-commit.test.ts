import { expect, setDefaultTimeout, test } from "bun:test"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import type { ExtentWriteBatchItem } from "../vfs/diskfs/disk.js"
import type { DiskfsOpenOptions } from "../vfs/diskfs/engine.js"
import { RESERVE_BYTES, SpaceReserve } from "../vfs/diskfs/commit/space-reserve.js"
import { SyncCaller } from "../vfs/engine-helpers.js"
import { Errno, ROOT_CALLER, VfsEngine, VfsErrnoError } from "../vfs/index.js"
import { BLOCKS_PER_EXTENT } from "../vfs/diskfs/format.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import type { VfsRevisionReader } from "../vfs/ofd.js"
import type { VfsRootedFilesystem } from "../vfs/rooted.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * A commit that finds no room keeps its writes for the next one. Whatever happens meanwhile, reads
 * see every acknowledged change, and a volume opened again holds exactly what the last commit to
 * land had.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const FULL = "storage is full"
const enc = new TextEncoder()
const dec = new TextDecoder()
const noRoom = () => new VfsErrnoError(Errno.ENOSPC, FULL)

/** Takes part of each batch and refuses the rest while full, as storage over its quota does. */
class FullDisk extends FaultingMemoryDisk {
  full = false
  refusals = 0
  onPublish: (() => void) | undefined

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    if (!this.full) return super.writeBatch(items)
    this.refusals++
    await super.writeBatch(items.slice(0, items.length >> 1))
    throw noRoom()
  }

  override async publishRoot(...args: Parameters<FaultingMemoryDisk["publishRoot"]>) {
    await super.publishRoot(...args)
    this.onPublish?.()
  }
}

interface Volume {
  readonly engine: VfsEngine
  readonly driver: DiskfsDriver
  readonly root: VfsRootedFilesystem
  close(): Promise<void>
}

async function open(disk: FaultingMemoryDisk, options: DiskfsOpenOptions = {}): Promise<Volume> {
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, ...options })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  const close = async () => {
    await root.close()
    await driver.release()
  }
  return { engine, driver, root, close }
}

/** What the volume should hold, by file name. */
type Files = Map<string, Uint8Array>

async function contents(root: VfsRootedFilesystem): Promise<Files> {
  const files: Files = new Map()
  for await (const page of root.readdir("."))
    for (const entry of page) {
      const name = dec.decode(entry.name)
      files.set(name, (await root.readFile(name)).bytes.slice())
    }
  return files
}

/** A repeatable generator (mulberry32), so a failing seed fails again. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

/** Whether `step` succeeded. Only a lack of room may refuse it. */
async function accepted(step: Promise<unknown>): Promise<boolean> {
  try {
    await step
    return true
  } catch (error) {
    if (error instanceof VfsErrnoError && error.errno === Errno.ENOSPC) return false
    throw error
  }
}

const NAMES = ["a", "b", "c", "d", "e", "f"]
const MAX_BYTES = 20_000
const STEPS = 150
const MAX_REVISIONS = 3
const SEEDS = Array.from({ length: 20 }, (_, seed) => seed + 1)

/** Random changes to a volume, each made to `files` too once the volume took it. */
class Changes {
  readonly files: Files = new Map()
  private readonly revisions: { reader: VfsRevisionReader; bytes: Uint8Array }[] = []

  constructor(
    private readonly root: VfsRootedFilesystem,
    private readonly random: (below: number) => number,
  ) {}

  private name(): string {
    return NAMES[this.random(NAMES.length)]!
  }

  private existing(): string | undefined {
    return Array.from(this.files.keys())[this.random(Math.max(1, this.files.size))]
  }

  async write(): Promise<void> {
    const name = this.name()
    const created = await accepted(this.create(name))
    if (!created) return
    const before = this.files.get(name) ?? new Uint8Array()
    this.files.set(name, before)
    const offset = this.random(before.byteLength + 1)
    const bytes = new Uint8Array(1 + this.random(MAX_BYTES)).fill(1 + this.random(255))
    const file = await this.root.open(name, { access: "readwrite" })
    const written = await accepted(file.write(bytes, { offset: BigInt(offset) }))
    await file.close()
    if (!written) return
    const after = new Uint8Array(Math.max(before.byteLength, offset + bytes.byteLength))
    after.set(before)
    after.set(bytes, offset)
    this.files.set(name, after)
  }

  private async create(name: string): Promise<void> {
    await (await this.root.open(name, { access: "readwrite", create: true })).close()
  }

  async truncate(): Promise<void> {
    const name = this.existing()
    if (name === undefined) return
    const before = this.files.get(name)!
    const size = this.random(before.byteLength + 1)
    const file = await this.root.open(name, { access: "readwrite" })
    await file.truncate(BigInt(size))
    await file.close()
    this.files.set(name, before.slice(0, size))
  }

  async rename(): Promise<void> {
    const from = this.existing()
    const to = this.name()
    if (from === undefined || from === to) return
    await this.root.rename(from, to)
    this.files.set(to, this.files.get(from)!)
    this.files.delete(from)
  }

  async unlink(): Promise<void> {
    const name = this.existing()
    if (name === undefined) return
    await this.root.unlink(name)
    this.files.delete(name)
  }

  /** Open a revision of a file, or close the oldest of a few. */
  async revision(): Promise<void> {
    if (this.revisions.length === MAX_REVISIONS) return this.revisions.shift()!.reader.close()
    const name = this.existing()
    if (name === undefined) return
    const reader = await this.root.openRevision(name)
    this.revisions.push({ reader, bytes: this.files.get(name)! })
  }

  async expectRevisionsKept(): Promise<void> {
    for (const { reader, bytes } of this.revisions) {
      const read = new Uint8Array(bytes.byteLength)
      await reader.read(read, 0n)
      expect(read).toEqual(bytes.slice())
    }
  }

  async closeRevisions(): Promise<void> {
    for (const { reader } of this.revisions.splice(0)) await reader.close()
  }
}

test.each(SEEDS)(
  "random changes around failed commits all reach the disk: seed %d",
  async (seed) => {
    const random = randomFrom(seed)
    const disk = new FullDisk()
    const { driver, root, close } = await open(disk)
    const changes = new Changes(root, random)
    let saved: Files = new Map()
    disk.onPublish = () => (saved = new Map(changes.files))
    const step = [
      () => changes.write(),
      () => changes.write(),
      () => changes.truncate(),
      () => changes.rename(),
      () => changes.unlink(),
      () => changes.revision(),
      () => accepted(root.sync()),
      () => accepted(driver.collectGarbage()),
      async () => void (disk.full = !disk.full),
    ]
    for (let taken = 0; taken < STEPS; taken++) {
      await step[random(step.length)]!()
      expect(await contents(root)).toEqual(changes.files)
      await changes.expectRevisionsKept()
      if (taken % 10 === 0) await expectReopened(disk, saved)
    }
    expect(disk.refusals).toBeGreaterThan(0)

    disk.full = false
    await root.sync()
    await changes.closeRevisions()
    await expectReopened(disk, changes.files)
    await close()
    await expectReopened(disk, changes.files)
  },
)

async function expectReopened(disk: FaultingMemoryDisk, files: Files): Promise<void> {
  const again = await open(disk.cloneAfterCrash())
  expect(await contents(again.root)).toEqual(files)
  await again.close()
}

/** `a` was saved, and a commit of its next bytes found no room. */
async function failedCommit() {
  const disk = new FullDisk()
  const volume = await open(disk)
  const file = await volume.root.open("a", { access: "readwrite", create: true })
  await file.write(enc.encode("saved"), { offset: 0n })
  await volume.root.sync()
  disk.full = true
  await file.write(enc.encode("later"), { offset: 0n })
  expect(await accepted(volume.root.sync())).toBe(false)
  return { ...volume, disk, file }
}

test("a program that ignores the refusal does not repeat the commit for every write", async () => {
  const { root, disk, file, close } = await failedCommit()
  const refusals = disk.refusals
  const startedAt = performance.now()
  for (let write = 0; write < 200; write++)
    expect(await accepted(file.write(enc.encode("again"), { offset: 0n }))).toBe(false)
  // One commit a second at most, however slow the machine runs this.
  const seconds = Math.floor((performance.now() - startedAt) / 1_000)
  expect(disk.refusals - refusals).toBeLessThanOrEqual(seconds)

  const before = disk.refusals
  expect(await accepted(root.sync())).toBe(false)
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.refusals - before).toBe(2)
  disk.full = false
  await file.close()
  await close()
})

test("a filesystem that cannot be saved does not keep the others from it", async () => {
  const engine = new VfsEngine()
  const disks = [new FullDisk(), new FullDisk(), new FullDisk()]
  for (const [index, disk] of disks.entries()) {
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
    await engine.mount({ at: index === 0 ? "/" : `/${index}`, driver, createMountPoint: true })
    const root = await engine.openRoot(index === 0 ? "/" : `/${index}`)
    await (await root.open("a", { access: "readwrite", create: true })).close()
  }
  disks[0]!.full = true
  disks[1]!.full = true
  const failure = await engine.syncAll(SyncCaller.PAGE).catch((error: unknown) => error)
  expect(failure).toMatchObject({ errno: Errno.ENOSPC })
  expect(String(failure)).toContain(`${FULL}; ${FULL}`)
  const last = await open(disks[2]!.cloneAfterCrash())
  expect(Array.from((await contents(last.root)).keys())).toEqual(["a"])
  await last.close()
})

test("a write after something was deleted tries the commit at once", async () => {
  const { root, disk, file, close } = await failedCommit()
  await root.unlink("a")
  disk.full = false
  await (await root.open("b", { access: "readwrite", create: true })).close()
  await root.sync()
  await file.close()
  await close()
})

/** Storage with room for `blocks` blocks, counted as the length each file reaches. */
class CappedDisk extends FaultingMemoryDisk {
  blocks = Number.POSITIVE_INFINITY
  reserved = 0
  private readonly lengths = new Map<number, number>()

  get used(): number {
    return Array.from(this.lengths.values()).reduce(
      (total, length) => total + length,
      this.reserved,
    )
  }

  override async truncateExtent(extent: number, blocks: number): Promise<void> {
    await super.truncateExtent(extent, blocks)
    this.lengths.set(extent, Math.min(blocks, this.lengths.get(extent) ?? 0))
  }

  override async reclaimExtent(extent: number): Promise<void> {
    await super.reclaimExtent(extent)
    this.lengths.delete(extent)
  }

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    const before = new Map(this.lengths)
    for (const { address } of items) {
      const length = this.lengths.get(address.extent) ?? 0
      this.lengths.set(address.extent, Math.max(length, address.block + 1))
    }
    if (this.used <= this.blocks) return super.writeBatch(items)
    for (const extent of this.lengths.keys()) this.lengths.set(extent, before.get(extent) ?? 0)
    throw noRoom()
  }
}

async function write(root: VfsRootedFilesystem, name: string, blocks: number): Promise<void> {
  const file = await root.open(name, { access: "readwrite", create: true })
  await file.write(new Uint8Array(blocks * BLOCK_SIZE).fill(7), { offset: 0n })
  await file.close()
}

test("deleting what did not fit lets the rest be saved on a disk that stays as full", async () => {
  const disk = new CappedDisk()
  const { root, close } = await open(disk)
  await write(root, "saved", 4)
  await root.sync()
  disk.blocks = disk.used + 32
  await write(root, "small", 2)
  await write(root, "large", 64)
  expect(await accepted(root.sync())).toBe(false)

  await root.unlink("large")
  await root.sync()
  const again = await open(disk.cloneAfterCrash())
  expect(Array.from((await contents(again.root)).keys()).toSorted()).toEqual(["saved", "small"])
  await again.close()
  await close()
})

const UNSAVED = 20

/** What pins the blocks that wait, until the function it answers is called. */
type Hold = (volume: Volume) => Promise<() => Promise<unknown>>

const holdRevision: Hold = async ({ root }) => {
  const revision = await root.openRevision("saved")
  return () => revision.close()
}
const holdLease: Hold = async ({ engine }) => {
  const lease = await engine.acquireExecutableLease("/saved", ROOT_CALLER)
  if (!lease) throw new Error("No lease")
  return () => lease.release()
}

test.each([
  { held: "a revision", hold: holdRevision },
  { held: "an executable lease", hold: holdLease },
])("each delete of an unsaved file helps, though $held was open for it", async ({ hold }) => {
  const disk = new CappedDisk()
  const volume = await open(disk)
  const { root, close } = volume
  await write(root, "saved", 1)
  await root.chmod("saved", 0o755)
  await root.sync()
  disk.blocks = disk.used + 32
  for (let index = 0; index < UNSAVED; index++) await write(root, `f${index}`, 2)
  expect(await accepted(root.sync())).toBe(false)

  // Every delete also rewrites tree pages. Were those not used again, no number would be enough.
  let left = UNSAVED
  let saved = false
  while (!saved && left > 0) {
    const release = await hold(volume)
    await root.unlink(`f${--left}`)
    saved = await accepted(root.sync())
    await release()
  }
  expect(saved).toBe(true)
  expect(left).toBeGreaterThan(0)
  await expectReopened(disk, await contents(root))
  await close()
})

/** Holds room back as OPFS does: a file of nothing that counts at its full length. */
class ReservingDisk extends CappedDisk {
  readonly held: number[] = []
  /** Called when a root is about to be published, which waits for the answer. */
  beforePublish: (() => Promise<void>) | undefined

  override async publishRoot(...args: Parameters<FaultingMemoryDisk["publishRoot"]>) {
    await this.beforePublish?.()
    return super.publishRoot(...args)
  }

  async holdReserve(bytes: number): Promise<void> {
    const blocks = bytes / BLOCK_SIZE
    if (blocks > this.reserved && this.used - this.reserved + blocks > this.blocks) throw noRoom()
    this.reserved = blocks
    this.held.push(blocks)
  }
}

const FULL_RESERVE = RESERVE_BYTES / BLOCK_SIZE
const KEPT_FOR_COLLECTION = 64
/** Lent to a commit, then to the collection after it, and taken back. */
const LENT_FOR_ONE_COMMIT = [KEPT_FOR_COLLECTION, 0, FULL_RESERVE]
/** Whole extents, which go back to the site once the file is gone. */
const SAVED = 3 * BLOCKS_PER_EXTENT
const WAITING = 100

/** The volume takes what is missing within about a second of a commit. */
async function expectFullReserve(disk: ReservingDisk): Promise<void> {
  const deadline = performance.now() + SUBPROCESS_TEST_MS / 2
  while (disk.reserved < FULL_RESERVE && performance.now() < deadline) await Bun.sleep(10)
  expect(disk.reserved).toBe(FULL_RESERVE)
}

/**
 * A volume that holds its reserve, a large saved file and a `small` one, on storage with `room`
 * blocks left.
 */
async function openReserving(room: number, small?: string) {
  const disk = new ReservingDisk()
  const volume = await open(disk)
  await write(volume.root, "saved", SAVED)
  if (small) await write(volume.root, small, 1)
  await volume.root.sync()
  await expectFullReserve(disk)
  disk.held.length = 0
  disk.blocks = disk.used + room
  return { ...volume, disk }
}

async function savedNames(disk: CappedDisk): Promise<string[]> {
  const again = await open(disk.cloneAfterCrash())
  const found = await names(again.root)
  await again.close()
  return found
}

test("deleting a saved file frees its space while other writes wait for room", async () => {
  const { root, disk, close } = await openReserving(20)
  await write(root, "waiting", WAITING)
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.held).toEqual([])

  await root.unlink("saved")
  await root.sync()
  expect(await savedNames(disk)).toEqual(["waiting"])
  expect(disk.held).toEqual(LENT_FOR_ONE_COMMIT)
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
  expect(disk.held).toEqual(LENT_FOR_ONE_COMMIT)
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
  disk.blocks = Number.POSITIVE_INFINITY
  await close()
})

test("a delete that frees less than what waits keeps everything, and the reserve", async () => {
  const { root, disk, close } = await openReserving(20)
  await write(root, "waiting", FULL_RESERVE + SAVED)
  expect(await accepted(root.sync())).toBe(false)
  await root.unlink("saved")
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.held).toEqual([KEPT_FOR_COLLECTION, FULL_RESERVE])
  expect(await savedNames(disk)).toEqual(["saved"])
  expect(await names(root)).toEqual(["waiting"])

  // What is missing becomes free elsewhere on the site.
  disk.blocks += SAVED + 2 * WAITING
  await root.sync()
  expect(await savedNames(disk)).toEqual(["waiting"])
  await close()
})

/** As much as fits only in the reserve. */
const MOST_WAITING = FULL_RESERVE - 2 * WAITING

/** Deleting the large file still frees what waits for room. */
async function expectReserveWorks({
  root,
  disk,
}: {
  root: VfsRootedFilesystem
  disk: ReservingDisk
}) {
  await root.unlink("saved")
  await root.sync()
  expect(await savedNames(disk)).toEqual(await names(root))
  await expectFullReserve(disk)
}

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

test("deleting a file that was saved only in part lends only for that part", async () => {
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

test("a delete frees its space though what waited took all the room it was lent", async () => {
  const { root, disk, close } = await openReserving(20)
  let blocks = FULL_RESERVE + 20
  await write(root, "waiting", blocks)
  const waiting = await root.open("waiting", { access: "readwrite" })
  await root.unlink("saved")
  while (blocks > FULL_RESERVE / 2 && !(await accepted(root.sync())))
    await waiting.truncate(BigInt(--blocks * BLOCK_SIZE))
  expect(blocks).toBeGreaterThan(FULL_RESERVE - 2 * WAITING)
  expect(await savedNames(disk)).toEqual(["waiting"])
  expect(disk.reserved).toBe(FULL_RESERVE)
  await waiting.close()
  await close()
})

test.each([300, 20])(
  "saves by rename beside %i new blocks leave most of the reserve",
  async (blocks) => {
    const volume = await openReserving(2_000, "config")
    const { root, disk, close } = volume
    const saveBoth = async (step: number) => {
      await write(root, `new${step}`, blocks)
      await write(root, "config.new", 1)
      await root.rename("config.new", "config")
      await root.sync()
    }
    let step = 0
    while (step < 1_000 && (await accepted(saveBoth(step)))) step++
    expect(step).toBeLessThan(1_000)
    expect(disk.reserved).toBeGreaterThan(FULL_RESERVE / 2 - 2 * WAITING)
    await expectReserveWorks(volume)
    await close()
  },
)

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

test("a volume with less room than the reserve holds the part that fits", async () => {
  const disk = new ReservingDisk()
  const reserve = new SpaceReserve(disk)
  disk.blocks = (FULL_RESERVE / 16) * 5 + 1
  await reserve.take()
  expect(disk.reserved).toBe((FULL_RESERVE / 16) * 5)
  disk.blocks = FULL_RESERVE
  await reserve.take()
  expect(disk.reserved).toBe(FULL_RESERVE)
  expect(reserve.wanting).toBe(false)
  disk.blocks = 1
  expect(await reserve.lend(RESERVE_BYTES)).toBe(true)
  await reserve.release()
  await reserve.take()
  expect(disk.reserved).toBe(0)
  expect(await reserve.lend(RESERVE_BYTES)).toBe(false)
  expect(reserve.wanting).toBe(true)
})

/** A volume whose last commit found no room, with a saved file's revision pinned. */
async function failedCommitUnderRevision(maxBlocks?: bigint) {
  const disk = new FullDisk()
  const volume = await open(disk, { maxBlocks })
  await write(volume.root, "pinned", 1)
  await volume.root.sync()
  const revision = await volume.root.openRevision("pinned")
  await write(volume.root, "later", 1)
  disk.full = true
  expect(await accepted(volume.root.sync())).toBe(false)
  const pinnedBytes = async () => {
    const bytes = new Uint8Array(BLOCK_SIZE)
    await revision.read(bytes, 0n)
    return bytes
  }
  return { ...volume, disk, revision, pinnedBytes }
}

test("failed retries keep no blocks, also while a revision of a file is open", async () => {
  const { driver, root, disk, revision, pinnedBytes, close } = await failedCommitUnderRevision(64n)
  const allocated = driver.currentAllocatedBlocks
  for (let retry = 0; retry < 60; retry++) expect(await accepted(root.sync())).toBe(false)
  expect(driver.currentAllocatedBlocks).toBe(allocated)

  disk.full = false
  await root.sync()
  expect(await pinnedBytes()).toEqual(new Uint8Array(BLOCK_SIZE).fill(7))
  await revision.close()
  await expectReopened(disk, await contents(root))
  await close()
})

test.each([
  { volume: "a small volume", maxBlocks: 64n, most: 64n },
  { volume: "memory", maxBlocks: undefined, most: 160n },
])("renames and shrinks over a failed commit do not fill $volume", async ({ maxBlocks, most }) => {
  const { driver, root, disk, revision, pinnedBytes, close } =
    await failedCommitUnderRevision(maxBlocks)
  const file = await root.open("later", { access: "readwrite" })
  for (let size = BLOCK_SIZE - 1; size > BLOCK_SIZE - 200; size--) {
    await file.truncate(BigInt(size))
    await root.rename("later", "renamed")
    await root.rename("renamed", "later")
  }
  await file.close()
  expect(driver.currentAllocatedBlocks).toBeLessThanOrEqual(most)
  expect(await pinnedBytes()).toEqual(new Uint8Array(BLOCK_SIZE).fill(7))

  disk.full = false
  await root.sync()
  await expectReopened(disk, await contents(root))
  await revision.close()
  await close()
})

/** Fails for good at the next block write, or read, once told to. */
class BreakingDisk extends FaultingMemoryDisk {
  breaks = false
  readsBreak = false
  faulted = false
  /** Called before blocks are written, which waits for the result. */
  onWrite = async () => {}
  /** Called before a root is published, which waits for the result. */
  onPublish = async () => {}

  override async publishRoot(...args: Parameters<FaultingMemoryDisk["publishRoot"]>) {
    await this.onPublish()
    return super.publishRoot(...args)
  }

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    await this.onWrite()
    if (!this.breaks) return super.writeBatch(items)
    this.break()
  }

  override async read(...args: Parameters<FaultingMemoryDisk["read"]>): Promise<void> {
    if (!this.readsBreak) return super.read(...args)
    this.break()
  }

  private break(): never {
    this.faulted = true
    throw new VfsErrnoError(Errno.EIO, "the disk broke")
  }
}

test("a disk that breaks during a stage append takes unsaved writes back at once", async () => {
  const disk = new BreakingDisk()
  const { driver, root } = await open(disk)
  await write(root, "a", 1)
  await root.sync()
  const saved = await contents(root)
  await root.rename("a", "unsaved")
  const stage = await driver.openFileStage()
  disk.breaks = true
  // Long enough to spill to the disk before any commit.
  const append = driver.appendFileStage(stage, new Uint8Array(256 * BLOCK_SIZE))
  await expect(append).rejects.toMatchObject({ errno: Errno.EIO })
  expect(await contents(root)).toEqual(saved)
  await root.close()
  await driver.release()
})

test("a disk that breaks while a root is being published keeps what that root holds", async () => {
  const disk = new BreakingDisk()
  const { driver, root } = await open(disk)
  await write(root, "a", 1)
  await root.sync()
  const stage = await driver.openFileStage()
  const rolledBack = new Promise<void>((resolve) => driver.onRollback(resolve))
  const publishing = Promise.withResolvers<void>()
  disk.onPublish = () => publishing.promise
  await root.rename("a", "published")
  const syncing = root.sync()
  await root.rename("published", "unsaved")
  disk.breaks = true
  const append = driver.appendFileStage(stage, new Uint8Array(256 * BLOCK_SIZE))
  await expect(append).rejects.toMatchObject({ errno: Errno.EIO })
  publishing.resolve()
  await syncing
  await rolledBack
  expect(await names(root)).toEqual(["published"])
  await root.close()
  await driver.release()
})

test.each([
  {
    finder: "a read",
    find: async (root: VfsRootedFilesystem, disk: BreakingDisk) => {
      disk.readsBreak = true
      await root.readFile("unsaved")
    },
  },
  {
    finder: "the next sync",
    find: async (root: VfsRootedFilesystem, disk: BreakingDisk) => {
      disk.faulted = true
      await root.sync()
    },
  },
  {
    finder: "the next write",
    find: async (root: VfsRootedFilesystem, disk: BreakingDisk) => {
      disk.faulted = true
      await write(root, "b", 1)
    },
  },
])("a broken disk that $finder finds takes unsaved writes back", async ({ find }) => {
  const disk = new BreakingDisk()
  // Keeps one block, so reading the file has to ask the disk.
  const { driver, root } = await open(disk, { dataCacheLimit: 1 })
  await write(root, "a", 2)
  await root.sync()
  await root.rename("a", "unsaved")
  let rollbacks = 0
  const rolledBack = new Promise<void>((resolve) =>
    driver.onRollback(() => {
      rollbacks++
      resolve()
    }),
  )
  await expect(find(root, disk)).rejects.toMatchObject({ errno: Errno.EIO })
  await rolledBack
  // A fault is for good, though this disk can be read again to see what is left.
  disk.readsBreak = false
  expect(await names(root)).toEqual(["a"])
  await expect(root.sync()).rejects.toMatchObject({ errno: Errno.EIO })
  await root.close()
  await driver.release()
  expect(rollbacks).toBe(1)
})

test("a broken disk found while a root is being published keeps what that root holds", async () => {
  const disk = new BreakingDisk()
  const { driver, root } = await open(disk)
  await write(root, "a", 1)
  await root.sync()
  const rolledBack = new Promise<void>((resolve) => driver.onRollback(resolve))
  const publishing = Promise.withResolvers<void>()
  disk.onPublish = () => publishing.promise
  await root.rename("a", "published")
  const syncing = root.sync()
  await root.rename("published", "unsaved")
  const later = accepted(root.sync()).catch((error: VfsErrnoError) => error.errno)
  disk.faulted = true
  await expect(root.sync()).rejects.toMatchObject({ errno: Errno.EIO })
  publishing.resolve()
  await syncing
  await rolledBack
  expect(await later).toBe(Errno.EIO)
  expect(await names(root)).toEqual(["published"])
  await root.close()
  await driver.release()
})

/** A step that says when it was reached and ends only when told to. */
function heldStep() {
  const reached = Promise.withResolvers<void>()
  const ended = Promise.withResolvers<void>()
  const step = () => {
    reached.resolve()
    return ended.promise
  }
  return { step, reached: reached.promise, end: ended.resolve, fail: ended.reject }
}

test("a failed sync answers after unsaved writes are taken back, also on a busy volume", async () => {
  const disk = new BreakingDisk()
  const { driver, root } = await open(disk)
  await write(root, "a", 1)
  await root.sync()
  const stage = await driver.openFileStage()
  const publish = heldStep()
  disk.onPublish = publish.step
  await root.rename("a", "unsaved")
  const seen = root.sync().catch(() => names(root))
  await publish.reached
  const spill = heldStep()
  disk.onWrite = spill.step
  const append = driver.appendFileStage(stage, new Uint8Array(256 * BLOCK_SIZE))
  await spill.reached
  publish.fail(new VfsErrnoError(Errno.EIO, "the disk broke"))
  // Long enough for a sync that does not wait to answer too early.
  await Bun.sleep(10)
  spill.end()
  expect(await seen).toEqual(["a"])
  await append.catch(() => {})
  await root.close()
  await driver.release()
})

test("growing a file by truncating it is refused like a write", async () => {
  const { root, file, disk, close } = await failedCommit()
  expect(await accepted(file.truncate(8192n))).toBe(false)
  await file.truncate(1n)
  expect((await root.readFile("a")).bytes.slice()).toEqual(enc.encode("l"))
  disk.full = false
  await file.close()
  await close()
})

test("a full volume takes a new mode and new times, and does not try the commit for them", async () => {
  const startedAt = performance.now()
  const { root, disk, file, close } = await failedCommit()
  const refusals = disk.refusals
  await root.chmod("a", 0o640)
  await root.setTimes("a", { mtimeNs: 5n })
  expect(await root.stat("a")).toMatchObject({ mtimeNs: 5n })
  await file.close()
  expect(await accepted(write(root, "b", 1))).toBe(false)
  // After a second, a write tries the commit whatever happened meanwhile.
  if (performance.now() - startedAt < 1_000) expect(disk.refusals).toBe(refusals)

  disk.full = false
  await root.sync()
  const again = await open(disk.cloneAfterCrash())
  expect((await again.root.stat("a")).mode & 0o777).toBe(0o640)
  expect((await again.root.stat("a")).mtimeNs).toBe(5n)
  await again.close()
  await close()
})

test("stages and operations that need not land are refused like a write", async () => {
  const disk = new FullDisk()
  const { driver, root, close } = await open(disk)
  const stage = await driver.openFileStage()
  await root.sync()
  await write(root, "a", 1)
  disk.full = true
  expect(await accepted(root.sync())).toBe(false)

  const name = enc.encode("new")
  const steps = () => [
    driver.openFileStage(),
    driver.appendFileStage(stage, enc.encode("tail")),
    driver.commitFileStage(stage, 1n, name, { durable: false }),
    driver.replaceSymlinkWithReceipt(1n, name, enc.encode("a"), { durable: false }),
  ]
  for (const step of steps()) expect(await accepted(step)).toBe(false)
  expect(await names(root)).toEqual(["a"])

  disk.full = false
  await root.sync()
  await driver.appendFileStage(stage, enc.encode("tail"))
  await driver.commitFileStage(stage, 1n, name, { durable: false })
  expect((await root.readFile("new")).bytes.slice()).toEqual(enc.encode("tail"))
  await close()
})

async function names(root: VfsRootedFilesystem): Promise<string[]> {
  const found: string[] = []
  for await (const page of root.readdir(".")) {
    for (const entry of page) found.push(dec.decode(entry.name))
  }
  return found.toSorted()
}

test("a durable operation that failed and was undone leaves nothing to try again", async () => {
  const disk = new FullDisk()
  const { driver, root, close } = await open(disk)
  const stage = await driver.openFileStage()
  await driver.appendFileStage(stage, new Uint8Array(BLOCK_SIZE))
  await root.sync()
  await driver.appendFileStage(stage, enc.encode("tail"))
  disk.full = true
  const commit = () => driver.commitFileStage(stage, 1n, enc.encode("staged"), { durable: true })
  expect(await accepted(commit())).toBe(false)
  expect(driver.awaitsRetry).toBe(false)
  // A collection commits first, also when only the stage's unwritten tail is new.
  expect(await accepted(driver.collectGarbage())).toBe(false)
  expect(driver.awaitsRetry).toBe(false)

  disk.full = false
  await write(root, "other", 1)
  expect(await accepted(commit())).toBe(true)
  expect((await root.stat("staged")).size).toBe(BigInt(BLOCK_SIZE + 4))
  await close()
})

test("a volume that let go of its storage awaits no retry", async () => {
  const { driver, root, file } = await failedCommit()
  expect(driver.awaitsRetry).toBe(true)
  await file.close()
  await root.close()
  expect(await accepted(driver.release())).toBe(false)
  expect(driver.awaitsRetry).toBe(false)
})

test("a replayed replacement whose commit fails can be tried again with its stage", async () => {
  const disk = new FullDisk()
  const { driver, root, close } = await open(disk)
  await write(root, "target", 1)
  await root.sync()
  const name = enc.encode("target")
  const replace = async (durable: boolean) => {
    const stage = await driver.openFileStage()
    await driver.appendFileStage(stage, enc.encode("replacement"))
    const run = () =>
      driver.replaceContentFromStage(stage, 1n, name, { opId: "replace-once", durable })
    return { stage, run }
  }
  await (await replace(false)).run()
  const replay = await replace(true)
  disk.full = true
  expect(await accepted(replay.run())).toBe(false)
  expect(replay.stage.closed).toBe(false)

  disk.full = false
  expect((await replay.run()).replayed).toBe(true)
  expect(replay.stage.closed).toBe(true)
  await expectReopened(disk, new Map([["target", enc.encode("replacement")]]))
  await close()
})
