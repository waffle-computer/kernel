import { afterEach, describe, expect, test } from "bun:test"
import { Errno, ROOT_CALLER, VfsEngine, VfsErrnoError } from "../vfs/index.js"
import { CowBTree, type BTreeEntry, type BTreeStorage } from "../vfs/diskfs/btree.js"
import type { ExtentDisk } from "../vfs/diskfs/disk.js"
import {
  CorruptDiskError,
  decodeSuperblockSlot,
  unpackPbn,
  type BlockAddress,
  type PhysicalRef,
} from "../vfs/diskfs/format.js"
import { ALL_TREE_KEYS } from "../vfs/diskfs/gc/gc.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { MAX_NODES_HELD, MAX_NODES_PER_READ } from "../vfs/diskfs/gc/node-read-ahead.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import { OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import { decodeRootRecord } from "../vfs/diskfs/root-record.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { makeInternalPage } from "./fixtures/btree-pages.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"

const teardown: (() => unknown)[] = []
afterEach(async () => {
  for (const step of teardown.splice(0).toReversed()) await step()
})

/** A tree in memory that notes how many nodes each direct read asks for, and how many it holds. */
class ReadLog {
  private readonly pages = new Map<bigint, Uint8Array>()
  private nextPbn = 1n
  readonly reads: number[] = []
  private unvisited = 0
  mostHeld = 0

  private readonly storage: BTreeStorage = {
    readNode: async (ref) => this.pages.get(ref.pbn)!,
    readNodesDirect: async (refs) => {
      this.reads.push(refs.length)
      this.unvisited += refs.length
      this.mostHeld = Math.max(this.mostHeld, this.unvisited)
      return refs.map((ref) => this.pages.get(ref.pbn)!)
    },
    allocateAndWriteNode: (bytes, incarnation, crc) => this.add(bytes, incarnation, crc!),
    nextIncarnation: () => this.nextPbn,
  }
  readonly btree = new CowBTree(this.storage)

  private add(page: Uint8Array, incarnation: bigint, crc: number): PhysicalRef {
    const pbn = this.nextPbn++
    this.pages.set(pbn, page)
    return { pbn, incarnation, crc }
  }

  /** `count` leaves of one large entry each, under as few internal nodes as fit. */
  bulkLoad(count: number): Promise<PhysicalRef> {
    const entries: BTreeEntry[] = Array.from({ length: count }, (_, i) => {
      const key = new Uint8Array(8)
      new DataView(key.buffer).setUint32(0, i)
      return { key, value: new Uint8Array(3_000) }
    })
    return this.btree.bulkLoadSorted(entries)
  }

  internal(children: readonly PhysicalRef[]): PhysicalRef {
    const { page, crc } = makeInternalPage(children, 1n)
    return this.add(page, 1n, crc)
  }

  leaves(count: number): Promise<PhysicalRef[]> {
    return Promise.all(Array.from({ length: count }, () => this.bulkLoad(1)))
  }

  /** Walk the tree past the cache, as a collection does. Returns the blocks in visiting order. */
  async walk(root: PhysicalRef, visitedNodes?: Set<bigint>): Promise<bigint[]> {
    const order: bigint[] = []
    const visit = (ref: PhysicalRef) => {
      this.unvisited--
      order.push(ref.pbn)
    }
    await this.btree.visitAllNodes(root, visit, { bypassCache: true, visitedNodes })
    return order
  }

  async walkCached(root: PhysicalRef): Promise<bigint[]> {
    const order: bigint[] = []
    await this.btree.visitAllNodes(root, (ref) => void order.push(ref.pbn))
    return order
  }
}

describe("a walk past the cache", () => {
  test("reads the children of a node together", async () => {
    const tree = new ReadLog()
    const root = await tree.bulkLoad(100)
    expect(await tree.walk(root)).toEqual(await tree.walkCached(root))
    expect(tree.reads).toEqual([1, 32, 32, 32, 4])
  })

  test("reads every level in batches and visits in the order of the tree", async () => {
    const tree = new ReadLog()
    const root = await tree.bulkLoad(300)
    const order = await tree.walk(root)
    expect(order).toEqual(await tree.walkCached(root))
    // 135 children fill an internal node.
    const full = [32, 32, 32, 32, 7]
    expect(tree.reads).toEqual([1, 3].concat(full, full, [30]))
    expect(order).toHaveLength(tree.reads.reduce((sum, count) => sum + count, 0))
  })

  test("holds at most 256 KiB of a tree that is both wide and as tall as trees get", async () => {
    const tree = new ReadLog()
    let root = tree.internal(await tree.leaves(150))
    // The first child of every node is another wide node, so each level leaves siblings waiting.
    for (let height = 3; height <= 16; height++) {
      root = tree.internal([root].concat(await tree.leaves(149)))
    }
    expect(await tree.walk(root)).toEqual(await tree.walkCached(root))
    expect(tree.mostHeld).toBe(MAX_NODES_HELD)
    expect(MAX_NODES_HELD * BLOCK_SIZE).toBe(256 * 1024)
    expect(Math.max(...tree.reads)).toBe(MAX_NODES_PER_READ)
  })

  test("takes no filter, which could refuse a node it has read ahead", () => {
    const walkFiltered = (btree: CowBTree, root: PhysicalRef) =>
      // @ts-expect-error a walk past the cache takes no `enter`
      btree.visitAllNodes(root, () => {}, { bypassCache: true, enter: () => false })
    expect(typeof walkFiltered).toBe("function")
  })

  test("does not read nodes it visited, and lets go of one that is named twice", async () => {
    const tree = new ReadLog()
    const leaves = await tree.leaves(70)
    const root = tree.internal(leaves.flatMap((leaf) => [leaf, leaf]))
    const visited = new Set(leaves.slice(0, 10).map((leaf) => leaf.pbn))
    expect(await tree.walk(root, visited)).toEqual(
      [root.pbn].concat(leaves.slice(10).map((leaf) => leaf.pbn)),
    )
    // Pages kept for the second mention would shrink the later reads.
    expect(tree.reads).toEqual([1, 32, 32, 32, 24])
  })
})

const Damage = {
  BIT_FLIP: "a damaged block",
  MISSING: "a missing block",
  UNREADABLE: "an unreadable block",
} as const
type Damage = (typeof Damage)[keyof typeof Damage]

const sameBlock = (a: BlockAddress, b: BlockAddress) => a.extent === b.extent && a.block === b.block

/** A memory disk that reads several blocks in one request, as the OPFS disk does. */
class BatchDisk extends FaultingMemoryDisk {
  readonly batches: (readonly BlockAddress[])[] = []
  bad?: { readonly address: BlockAddress; readonly error: Error; readonly fatal: boolean }
  /** Awaited before a batch is read. */
  beforeBatch?: () => Promise<void>
  private broken = false

  get faulted(): boolean {
    return this.broken
  }

  override async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    if (this.bad && sameBlock(address, this.bad.address)) {
      this.broken = this.bad.fatal
      throw this.bad.error
    }
    return super.read(address, into)
  }

  async readBatch(addresses: readonly BlockAddress[]): Promise<readonly Uint8Array[]> {
    this.batches.push(addresses)
    await this.beforeBatch?.()
    const blocks: Uint8Array[] = []
    for (const address of addresses) {
      const block = new Uint8Array(BLOCK_SIZE)
      await this.read(address, block)
      blocks.push(block)
    }
    return blocks
  }
}

/** The same disk with nothing but single reads. */
class SingleDisk extends BatchDisk {
  override readonly readBatch = undefined as never
}

const FILES = 600
const fill = (value: number) => new Uint8Array(BLOCK_SIZE).fill(value)
const name = (i: number) => `file-${String(i).padStart(4, "0")}`

/** A volume of many files in two commits, so that its fallback slot has a tree with many leaves. */
async function mountMany(disk: ExtentDisk) {
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    autoGc: false,
    dataCacheLimit: 0,
  })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  const write = async (i: number, bytes: Uint8Array) => {
    const fd = await root.open(name(i), { access: "write", create: true, truncate: true })
    await fd.write(bytes)
    await fd.close()
  }
  for (let i = 0; i < FILES; i++) await write(i, fill(i & 0xff))
  await root.sync()
  await write(0, fill(0xee))
  await root.sync()
  return { driver, root, write }
}

/** The leaves of the file tree that the fallback slot names. */
async function fallbackFileLeaves(disk: ExtentDisk, driver: DiskfsDriver) {
  const slots = await Promise.all(
    ([0, 1] as const).map(async (slot) => {
      const bytes = new Uint8Array(BLOCK_SIZE)
      await disk.readMeta(slot, bytes)
      return decodeSuperblockSlot(bytes)!
    }),
  )
  slots.sort((a, b) => Number(a.commitSequence - b.commitSequence))
  const page = new Uint8Array(BLOCK_SIZE)
  await disk.read(unpackPbn(slots[0]!.rootRef.pbn), page)
  const { roots } = decodeRootRecord(page, slots[0]!.rootRef)
  const { btree } = driver as unknown as { readonly btree: CowBTree }
  return btree.listDirectChildRefs(roots.fileBlocks)
}

function damage(disk: BatchDisk, kind: Damage, address: BlockAddress, fatal = false): void {
  if (kind === Damage.BIT_FLIP) {
    disk.corruptDurableBlock(address, 40)
    return
  }
  const error =
    kind === Damage.MISSING
      ? new CorruptDiskError(VfsErrorCode.CorruptDisk, "Missing physical block")
      : new VfsErrnoError(Errno.EIO, "Injected read failure")
  disk.bad = { address, error, fatal }
}

describe("a collection that meets bad blocks", () => {
  const cases = Object.values(Damage).flatMap((kind) => [
    [kind, "in the middle of a batch", BatchDisk] as const,
    [kind, "with single reads", SingleDisk] as const,
  ])
  test.each(cases)("%s %s frees nothing", async (kind, _how, Disk) => {
    const disk = new Disk()
    const { driver, root, write } = await mountMany(disk)
    const leaves = await fallbackFileLeaves(disk, driver)
    const address = unpackPbn(leaves[4]!.pbn)
    disk.batches.length = 0
    damage(disk, kind, address)
    const { freeBlockCount } = driver
    const { writeCount, publishCount } = disk

    const refused = await driver.collectGarbage()
    expect(refused).toMatchObject({ reclamationDisabled: true, blocksReclaimed: 0n })
    expect(driver.freeBlockCount).toBe(freeBlockCount)
    expect(disk).toMatchObject({ writeCount, publishCount })
    if (Disk === BatchDisk) {
      const at = disk.batches.at(-1)!.findIndex((read) => sameBlock(read, address))
      expect(at).toBeGreaterThan(0)
      expect(at).toBeLessThan(disk.batches.at(-1)!.length - 1)
    }

    // The block belongs to the active tree too, which memory still holds: write its files anew.
    for (let i = 0; i < FILES; i++) await write(i, fill(1))
    await root.sync()
    await driver.rotateFallbackSlot()
    expect(await driver.collectGarbage()).toMatchObject({ reclamationDisabled: false })
    expect(driver.freeBlockCount).toBeGreaterThan(freeBlockCount)
  })

  test.each([
    ["in the middle of a batch", BatchDisk],
    ["with single reads", SingleDisk],
  ])("a read %s that breaks the disk fails the collection", async (_how, Disk) => {
    const disk = new Disk()
    const { driver } = await mountMany(disk)
    const leaves = await fallbackFileLeaves(disk, driver)
    damage(disk, Damage.UNREADABLE, unpackPbn(leaves[4]!.pbn), true)
    const { writeCount, publishCount } = disk
    await expect(driver.collectGarbage()).rejects.toThrow("Injected read failure")
    expect(disk).toMatchObject({ writeCount, publishCount })
  })
})

test("a read finishes and a commit waits while a batch is read, and neither loses a block", async () => {
  const disk = new BatchDisk()
  const { driver, root, write } = await mountMany(disk)
  const { ino } = await root.stat(name(3))
  const { ino: other } = await root.stat(name(5))
  const revision = await driver.captureRevision(ROOT_CALLER, ino)
  await write(3, fill(0xaa))
  await root.sync()

  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  disk.beforeBatch = () => {
    started.resolve()
    return release.promise
  }
  const collection = driver.collectGarbage()
  await started.promise
  // The commit replaces blocks of the tree the collection is reading.
  const { publishCount } = disk
  let landed = false
  const commit = write(4, fill(0xbb))
    .then(() => root.sync())
    .then(() => (landed = true))
  const block = new Uint8Array(BLOCK_SIZE)
  expect(await driver.readRange(ROOT_CALLER, other, 0n, block)).toBe(BLOCK_SIZE)
  expect(block).toEqual(fill(5))
  // The disk answers without a timer, so after this turn a commit that did not wait has landed.
  await Bun.sleep(0)
  expect(landed).toBe(false)
  expect(disk.publishCount).toBe(publishCount)
  disk.beforeBatch = undefined
  release.resolve()

  const { reclamationDisabled, blocksReclaimed } = await collection
  expect(reclamationDisabled).toBe(false)
  expect(blocksReclaimed).toBeGreaterThan(0n)
  await commit
  expect(await driver.readPages(revision, 0n, 1)).toEqual([fill(3)])
  driver.releaseRevision(revision)
  // Every block of both slots, read again from the disk and checked.
  expect(await driver.collectGarbage({ verifyDataCrc: true })).toMatchObject({
    reclamationDisabled: false,
  })
  const reopened = await DiskfsDriver.open(disk.cloneAfterCrash())
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: reopened })
  const after = await engine.openRoot("/")
  const expected = new Map([
    [0, 0xee],
    [3, 0xaa],
    [4, 0xbb],
  ])
  for (let i = 0; i < FILES; i++) {
    expect((await after.readFile(name(i))).bytes).toEqual(fill(expected.get(i) ?? i & 0xff))
  }
})

test("a collection over OPFS sends one message for many blocks", async () => {
  teardown.push(installFakeBrowserStorage().restore)
  const io = new OpfsIoWorkerEngine()
  const { port1, port2 } = new MessageChannel()
  const requests: OpfsIoRequest[] = []
  port2.onmessage = async (event: MessageEvent<OpfsIoRequest>) => {
    requests.push(event.data)
    const { response, transfer } = await io.handle(event.data)
    port2.postMessage(response, transfer)
  }
  teardown.push(() => port2.close())
  const disk = await OpfsExtentDisk.open({
    port: port1,
    dirName: "collection-reads",
    incarnation: 1,
    maxHandles: 8,
    handoffMs: 0,
  })
  teardown.push(() => disk.close())
  const { driver } = await mountMany(disk)
  requests.length = 0
  const { metadataPagesScanned } = await driver.collectGarbage()

  let singles = 0
  const batches: number[] = []
  for (const request of requests) {
    if (request.kind === OpfsIoKind.READ_BATCH) batches.push(request.addresses.length)
    if (request.kind === OpfsIoKind.READ) singles++
  }
  // The active tree is in memory. The fallback tree, about half of the total, comes from the disk:
  // its root record and the root of each tree alone, all below them together.
  const read = batches.reduce((sum, count) => sum + count, singles)
  expect(read).toBeGreaterThan(metadataPagesScanned / 3)
  expect(singles).toBeLessThanOrEqual(1 + ALL_TREE_KEYS.length)
  expect(batches.length).toBeLessThan(read / 8)
  expect(Math.max(...batches)).toBeLessThanOrEqual(MAX_NODES_PER_READ)
})
