import { describe, expect, test } from "bun:test"
import { CowBTree } from "../vfs/diskfs/btree.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import {
  cacheDiskDataBlock,
  readDiskRawBlock,
  type CachedDataBlock,
  type DiskReadHelperHost,
} from "../vfs/diskfs/read-helpers.js"
import { BLOCK_SIZE } from "../vfs/types.js"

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
