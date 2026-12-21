import { describe, expect, test } from "bun:test"
import { CowBTree, type BTreeEntry } from "../vfs/diskfs/btree.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import type { PhysicalRef } from "../vfs/diskfs/format.js"
import {
  cacheDiskDataBlock,
  readDiskRawBlock,
  type CachedDataBlock,
  type DiskReadHelperHost,
} from "../vfs/diskfs/read-helpers.js"
import { BLOCK_SIZE } from "../vfs/types.js"

interface TreeInternals {
  readonly cache: ReadonlyMap<bigint, unknown>
}

function keyOf(index: number): Uint8Array {
  const key = new Uint8Array(64)
  new DataView(key.buffer).setUint32(0, index)
  return key
}

/** A tree of `count` entries, two to a leaf, that counts the pages it reads back. */
async function buildTree(count: number, maxCachedPages: number) {
  const pages = new Map<bigint, Uint8Array>()
  const reads: bigint[] = []
  let next = 1n
  const tree = new CowBTree(
    {
      readNode: async (ref) => {
        reads.push(ref.pbn)
        return pages.get(ref.pbn)!
      },
      allocateAndWriteNode: (bytes, incarnation, crc) => {
        const pbn = next++
        pages.set(pbn, new Uint8Array(bytes))
        return { pbn, incarnation, crc: crc! }
      },
      nextIncarnation: () => next,
    },
    { maxCachedPages },
  )
  const entries = Array.from({ length: count }, (_, i): BTreeEntry => ({
    key: keyOf(i),
    value: new Uint8Array(1900).fill(i & 0xff),
  }))
  const root = await tree.bulkLoadSorted(entries)
  tree.clearCache()
  return { tree, root, reads, cached: (tree as unknown as TreeInternals).cache }
}

async function readEntry(tree: CowBTree, root: PhysicalRef, index: number): Promise<void> {
  const value = await tree.get(root, keyOf(index))
  expect(value?.[0]).toBe(index & 0xff)
}

describe("B+tree node cache", () => {
  test("never holds more than its limit", async () => {
    const limit = 128
    const { tree, root, cached } = await buildTree(1000, limit)
    for (let i = 0; i < 1000; i++) {
      await readEntry(tree, root, (i * 37) % 1000)
      expect(cached.size).toBeLessThanOrEqual(limit)
    }
    expect(cached.size).toBeGreaterThan(limit - limit / 32)
  })

  test("keeps the nodes every walk hits while leaves come and go", async () => {
    const { tree, root, reads } = await buildTree(1000, 128)
    for (let i = 0; i < 4000; i++) await readEntry(tree, root, (i * 37) % 1000)
    expect(reads.filter((pbn) => pbn === root.pbn)).toHaveLength(1)
  })

  test("keeps a hit leaf for half its limit in newer leaves", async () => {
    const limit = 128
    const { tree, root, reads } = await buildTree(1000, limit)
    for (let i = 0; i < limit; i++) await readEntry(tree, root, i * 2)
    // Each round hits leaf 0, then reads fewer new leaves than would push it out.
    let leaf = limit
    for (let round = 0; round < 5; round++) {
      await readEntry(tree, root, 0)
      const before = reads.length
      for (let i = 0; i < limit / 2; i++) await readEntry(tree, root, leaf++ * 2)
      expect(reads.length).toBeGreaterThan(before)
      const warm = reads.length
      await readEntry(tree, root, 0)
      expect(reads.length).toBe(warm)
    }
  })
})

function dataHost(limit: number, disk = new FaultingMemoryDisk()): DiskReadHelperHost {
  return {
    disk,
    btree: new CowBTree({
      readNode: () => Promise.reject(new Error("unused")),
      allocateAndWriteNode: () => Promise.reject(new Error("unused")),
      nextIncarnation: () => 1n,
    }),
    pendingBlocks: new Map(),
    dataCache: new Map<bigint, CachedDataBlock>(),
    dataCacheLimit: limit,
    syncDiskFault: () => {},
  }
}

describe("data block cache", () => {
  const block = new Uint8Array(BLOCK_SIZE)

  for (const limit of [1, 2, 63, 64, 256]) {
    test(`holds at most ${limit} blocks, and always the one just cached`, () => {
      const host = dataHost(limit)
      for (let pbn = 0n; pbn < BigInt(limit * 3); pbn++) {
        cacheDiskDataBlock(host, pbn, block)
        expect(host.dataCache.size).toBeLessThanOrEqual(limit)
        expect(host.dataCache.has(pbn)).toBe(true)
      }
      expect(host.dataCache.size).toBeGreaterThanOrEqual(limit - Math.floor(limit / 64))
    })
  }

  test("evicts the oldest blocks first and keeps one that was just read", async () => {
    const limit = 128
    const host = dataHost(limit)
    for (let pbn = 0n; pbn < BigInt(limit); pbn++) cacheDiskDataBlock(host, pbn, block)
    expect(await readDiskRawBlock(host, 0n)).toBe(block)
    cacheDiskDataBlock(host, 1000n, block)
    expect(host.dataCache.has(1n)).toBe(false)
    expect(host.dataCache.has(2n)).toBe(false)
    expect(host.dataCache.has(3n)).toBe(true)
    expect(host.dataCache.has(0n)).toBe(true)
  })

  test("a cache with no room keeps nothing", () => {
    const host = dataHost(0)
    cacheDiskDataBlock(host, 1n, block)
    expect(host.dataCache.size).toBe(0)
  })
})
