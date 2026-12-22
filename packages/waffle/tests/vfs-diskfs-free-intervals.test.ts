import { describe, expect, test } from "bun:test"
import { NodeKinds } from "../core/node-kinds.js"
import { DiskfsAllocator, insertFreeInterval } from "../vfs/diskfs/allocator.js"
import type { BTreeEntry } from "../vfs/diskfs/btree.js"
import {
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  EXTENT_STATE_ACTIVE,
  encodeExtentState,
  encodeFreeIntervalCount,
  type ExtentLocalityGroup,
  type FreeIntervalRecord,
} from "../vfs/diskfs/codec.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  MAX_EXTENT_ID,
  NULL_PHYSICAL_REF,
  packPbn,
  unpackPbn,
} from "../vfs/diskfs/format.js"
import { KeyTag, encodeU64Key } from "../vfs/diskfs/keys.js"
import { ROOT_CALLER } from "../vfs/index.js"
import { MutationKind } from "../vfs/types.js"
import { makeMemoryBTree } from "./fixtures/memory-btree.js"

const EXTENT_BLOCKS = BigInt(BLOCKS_PER_EXTENT)

/** A repeatable sequence of integers in `[0, below)`. */
function sequence(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}

/** The longest runs of consecutive blocks inside each extent, worked out from the blocks themselves. */
function runsOf(blocks: ReadonlySet<bigint>): FreeIntervalRecord[] {
  const runs: { startPbn: bigint; blockCount: bigint }[] = []
  for (const pbn of Array.from(blocks).toSorted((a, b) => Number(a - b))) {
    const last = runs.at(-1)
    const continues =
      last !== undefined &&
      last.startPbn + last.blockCount === pbn &&
      unpackPbn(last.startPbn).extent === unpackPbn(pbn).extent
    if (continues) last.blockCount++
    else runs.push({ startPbn: pbn, blockCount: 1n })
  }
  return runs
}

/** Counts how often anything looks at where a run starts. */
function countedRuns(count: number): { runs: FreeIntervalRecord[]; reads: () => number } {
  let reads = 0
  const runs = Array.from({ length: count }, (_, index) => ({
    get startPbn() {
      reads++
      return BigInt(index * 4)
    },
    blockCount: 1n,
  }))
  return { runs, reads: () => reads }
}

describe("free intervals", () => {
  test("random inserts leave the same runs as marking each block free", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const random = sequence(seed)
      const free = new Set<bigint>()
      const runs: FreeIntervalRecord[] = []
      for (let step = 0; step < 80; step++) {
        // Close to where two extents meet, so runs often touch across the boundary.
        const start = EXTENT_BLOCKS * BigInt(1 + random(2)) - 60n + BigInt(random(120))
        const room = Number(EXTENT_BLOCKS - (start % EXTENT_BLOCKS))
        const count = BigInt(Math.min(room, 1 + random(6)))
        const before = free.size
        for (let block = 0n; block < count; block++) free.add(start + block)
        expect(insertFreeInterval(runs, start, count)).toBe(BigInt(free.size - before))
        expect(runs).toEqual(runsOf(free))
      }
    }
  })

  test("a run that fills the gap between two joins them, and an empty one changes nothing", () => {
    const runs = [
      { startPbn: 10n, blockCount: 2n },
      { startPbn: 15n, blockCount: 1n },
    ]
    expect(insertFreeInterval(runs, 13n, 0n)).toBe(0n)
    expect(runs).toHaveLength(2)
    expect(insertFreeInterval(runs, 12n, 3n)).toBe(3n)
    expect(runs).toEqual([{ startPbn: 10n, blockCount: 6n }])
  })

  test("finding the place looks at a few runs, however many there are", () => {
    const COUNT = 4096
    // Halving looks at one run per doubling, then at the neighbors it might join.
    const mostReads = 2 * Math.log2(COUNT) + 16
    for (const place of [0, 1, COUNT / 2, COUNT - 2, COUNT - 1]) {
      const { runs, reads } = countedRuns(COUNT)
      expect(insertFreeInterval(runs, BigInt(place * 4 + 2), 1n)).toBe(1n)
      expect(reads()).toBeLessThanOrEqual(mostReads)
    }
  })
})

const LAST_PBN = packPbn({ extent: MAX_EXTENT_ID, block: BLOCKS_PER_EXTENT - 1 })
const MAX_BLOCKS = 1n << 43n

function run(startPbn: bigint, blockCount: bigint): FreeIntervalRecord {
  return { startPbn, blockCount }
}

function extentEntry(extentId: number, localityGroup: ExtentLocalityGroup): BTreeEntry {
  const value = encodeExtentState({
    extentId,
    allocatedBlocks: BLOCKS_PER_EXTENT,
    liveBlocks: 0,
    state: EXTENT_STATE_ACTIVE,
    localityGroup,
  })
  return { key: encodeU64Key(KeyTag.EXTENT, BigInt(extentId)), value }
}

/**
 * Loads an allocator from saved trees that hold these runs in this order, right or wrong. Each page
 * has a valid checksum.
 */
async function load(saved: {
  readonly free?: readonly FreeIntervalRecord[]
  readonly reserved?: readonly FreeIntervalRecord[]
}): Promise<DiskfsAllocator> {
  const btree = makeMemoryBTree()
  const runsUnder = (tag: number, runs: readonly FreeIntervalRecord[] = []) =>
    btree.bulkLoadSorted(
      runs.map(({ startPbn, blockCount }) => ({
        key: encodeU64Key(tag, startPbn),
        value: encodeFreeIntervalCount(blockCount),
      })),
    )
  const allocator = new DiskfsAllocator()
  await allocator.loadFromTrees(
    btree,
    await btree.bulkLoadSorted([
      extentEntry(0, EXTENT_GROUP_METADATA),
      extentEntry(MAX_EXTENT_ID, EXTENT_GROUP_DATA),
    ]),
    await runsUnder(KeyTag.FREE_INTERVAL, saved.free),
    await runsUnder(KeyTag.RESERVED_INTERVAL, saved.reserved),
    0n,
    0n,
  )
  return allocator
}

/** `count` runs of one block with a gap after each. */
function spacedRuns(first: bigint, count: number): FreeIntervalRecord[] {
  return Array.from({ length: count }, (_, index) => run(first + BigInt(index * 2), 1n))
}

describe("loading saved runs", () => {
  // As many as one batch of a scan by key holds. The last one is block 318.
  const BATCH = spacedRuns(64n, 128)
  const CORRUPT: Record<string, readonly FreeIntervalRecord[]> = {
    "leaves the address space": [run(8n, 1n), run(LAST_PBN, 2n)],
    "crosses into the next extent": [run(EXTENT_BLOCKS - 1n, 2n)],
    "starts outside the address space": [run(LAST_PBN + 1n, 1n)],
    "holds more blocks than a volume can": [run(8n, (1n << 64n) - 1n)],
    "shares a block with the one before": [run(8n, 3n), run(10n, 1n)],
    "comes before the one it follows": [run(10n, 1n), run(8n, 1n)],
    "overlaps the last of a full batch": BATCH.concat(run(317n, 2n)),
    "repeats the start of the last of a full batch": BATCH.concat(run(318n, 2n)),
  }

  test.each(Object.keys(CORRUPT))("a tree with a run that %s is corrupt", async (how) => {
    const runs = CORRUPT[how]!
    await expect(load({ free: runs })).rejects.toBeInstanceOf(CorruptDiskError)
    await expect(load({ reserved: runs })).rejects.toBeInstanceOf(CorruptDiskError)
  })

  test("a run may follow right after the last of a full batch", async () => {
    const runs = BATCH.concat(run(319n, 1n))
    const merged = BATCH.slice(0, -1).concat(run(318n, 2n))
    expect((await load({ free: runs })).listFreeIntervals()).toEqual(merged)
    const { reservedBlocks } = (await load({ reserved: runs })).captureSnapshot()
    expect(reservedBlocks).toEqual(runs.map(({ startPbn }) => startPbn))
  })

  test("a tree of several levels is read in order, and checked wherever a run is stored", async () => {
    // Enough for two levels of pages above the leaves.
    const runs = spacedRuns(0n, 30_000)
    expect((await load({ free: runs })).listFreeIntervals()).toEqual(runs)
    for (const place of [1, 128, 129, 200, 15_000, runs.length]) {
      const repeated = runs.toSpliced(place, 0, runs[place - 1]!)
      await expect(load({ free: repeated })).rejects.toBeInstanceOf(CorruptDiskError)
    }
  })

  test("a run may end at the last block there is, or where its extent does", async () => {
    const free = [run(8n, 1n), run(EXTENT_BLOCKS - 2n, 2n), run(EXTENT_BLOCKS, 1n)]
    const allocator = await load({ free: free.concat(run(LAST_PBN, 1n)) })
    const loaded = allocator.captureSnapshot()
    expect(loaded.freeIntervals).toEqual(free.concat(run(LAST_PBN, 1n)))

    allocator.beginSavepoint()
    const take = (group: ExtentLocalityGroup) =>
      allocator.allocatePbn({ group }, MAX_BLOCKS, MAX_BLOCKS)
    expect(take(EXTENT_GROUP_DATA)).toBe(LAST_PBN)
    expect(take(EXTENT_GROUP_METADATA)).toBe(8n)
    allocator.rollbackSavepoint()
    expect(allocator.captureSnapshot()).toEqual(loaded)
    expect((await load({ reserved: [run(LAST_PBN, 1n)] })).listReservedBlocks()).toEqual([LAST_PBN])
  })

  test("a volume that saved a run past the last block does not mount", async () => {
    const disk = new FaultingMemoryDisk()
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    const { allocator } = driver as unknown as { readonly allocator: DiskfsAllocator }
    // An extent for file data, so that creating a file leaves the run as it is.
    allocator.registerExtent(MAX_EXTENT_ID, EXTENT_GROUP_DATA)
    allocator.applyCommittedGcFree([run(LAST_PBN, 2n)])
    await driver.apply(ROOT_CALLER, {
      kind: MutationKind.CREATE,
      parent: 1n,
      name: new TextEncoder().encode("file"),
      nodeKind: NodeKinds.FILE,
      mode: 0o644,
      uid: 0,
      gid: 0,
      exclusive: true,
    })
    await driver.sync(0n)
    await expect(
      DiskfsDriver.open(disk.cloneAfterCrash(), { formatIfEmpty: false, autoGc: false }),
    ).rejects.toBeInstanceOf(CorruptDiskError)
  })
})
