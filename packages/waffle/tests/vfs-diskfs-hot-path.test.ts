import { describe, expect, test } from "bun:test"
import { NodeKinds } from "../core/node-kinds.js"
import { BLOCK_SIZE, Errno, ROOT_CALLER, VfsErrnoError } from "../vfs/index.js"
import { MutationKind } from "../vfs/types.js"
import { DiskfsAllocator } from "../vfs/diskfs/allocator.js"
import { CowBTree } from "../vfs/diskfs/btree.js"
import {
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  decodeFileBlock,
  encodeDirEntry,
  encodeFileBlock,
  encodeFreeIntervalCount,
  type DiskInode,
} from "../vfs/diskfs/codec.js"
import { encodeDiskfsCommitRoot } from "../vfs/diskfs/commit-root.js"
import { crc32 } from "../vfs/diskfs/crc32.js"
import { FaultingMemoryDisk, type ExtentDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  NULL_PHYSICAL_REF,
  copyBytes,
  decodeSuperblockSlot,
  packPbn,
  unpackPbn,
  type BlockAddress,
  type PhysicalRef,
} from "../vfs/diskfs/format.js"
import type { ReadEpochs } from "../vfs/diskfs/gc-pacer.js"
import {
  KeyTag,
  decodeFileBlockPage,
  decodeU64Key,
  encodeDirEntryKey,
  encodeDirEntryPrefix,
  encodeFileBlockKey,
  encodeFileBlockPrefix,
  encodeReverseLinkKey,
  encodeReverseLinkPrefix,
  encodeU64Key,
  validateDiskfsKey,
} from "../vfs/diskfs/keys.js"
import {
  readDiskDataBlock,
  readDiskDirectoryPage,
  readDiskFileRange,
  readDiskParentLinks,
  type CachedDataBlock,
  type DiskReadHelperHost,
} from "../vfs/diskfs/read-helpers.js"
import { createEmptyRoots, decodeRootRecord, type DiskfsRoots } from "../vfs/diskfs/root-record.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

interface DriverInternals {
  readonly btree: CowBTree
  readonly allocator: DiskfsAllocator
  readonly dataCache: Map<bigint, CachedDataBlock>
  readonly reads: ReadEpochs
  readonly roots: DiskfsRoots
}

function internals(driver: DiskfsDriver): DriverInternals {
  return driver as unknown as DriverInternals
}

function filledPage(seed: number): Uint8Array {
  const bytes = new Uint8Array(BLOCK_SIZE)
  for (let i = 0; i < BLOCK_SIZE; i++) bytes[i] = (seed + i * 17) & 0xff
  return bytes
}

async function createFile(
  driver: DiskfsDriver,
  parent: bigint,
  fileName: string,
  bytes?: Uint8Array,
): Promise<bigint> {
  const created = await driver.apply(ROOT_CALLER, {
    kind: MutationKind.CREATE,
    parent,
    name: encoder.encode(fileName),
    nodeKind: NodeKinds.FILE,
    mode: 0o644,
    uid: 0,
    gid: 0,
    exclusive: true,
  })
  const ino = created.inode!.ino
  if (bytes && bytes.byteLength > 0) {
    await driver.apply(ROOT_CALLER, {
      kind: MutationKind.WRITE,
      inode: ino,
      offset: 0n,
      bytes,
      append: false,
    })
  }
  return ino
}

async function readWholeFile(driver: DiskfsDriver, ino: bigint, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size)
  let offset = 0
  while (offset < size) {
    const read = await driver.readRange(ROOT_CALLER, ino, BigInt(offset), out.subarray(offset))
    if (read === 0) break
    offset += read
  }
  return out
}

function wrapDiskWithHooks(
  inner: FaultingMemoryDisk,
  hooks: {
    readonly onProvisionExtent?: (extentId: number) => Promise<void>
    readonly onPublishRoot?: (
      expectedSeq: bigint,
      slot: 0 | 1,
      slotBytes: Uint8Array,
    ) => Promise<void>
    readonly onReadAhead?: (
      address: BlockAddress,
      maxBlocks: number,
    ) => Promise<readonly { readonly block: number; readonly bytes: Uint8Array }[]>
  },
): ExtentDisk {
  return {
    backend: inner.backend,
    readOnly: inner.readOnly,
    readMeta: (slot, into) => inner.readMeta(slot, into),
    read: (addr, into) => inner.read(addr, into),
    ...(hooks.onReadAhead ? { readAhead: hooks.onReadAhead } : {}),
    write: (addr, bytes) => inner.write(addr, bytes),
    writeBatch: inner.writeBatch.bind(inner),
    publishRoot: (seq, slot, bytes) =>
      hooks.onPublishRoot
        ? hooks.onPublishRoot(seq, slot, bytes)
        : inner.publishRoot(seq, slot, bytes),
    provisionExtent: async (extentId) => {
      if (hooks.onProvisionExtent) await hooks.onProvisionExtent(extentId)
      return inner.provisionExtent(extentId)
    },
    truncateExtent: (extentId, blocks) => inner.truncateExtent(extentId, blocks),
    reclaimExtent: (extentId) => inner.reclaimExtent(extentId),
    close: () => inner.close(),
  }
}

async function seedMultiPrefixTree(
  btree: CowBTree,
  prefixes: readonly string[],
  perPrefix: number,
): Promise<PhysicalRef> {
  let root = NULL_PHYSICAL_REF
  for (const pfx of prefixes) {
    root = await insertPrefixEntries(btree, root, pfx, perPrefix)
  }
  return root
}

async function insertPrefixEntries(
  btree: CowBTree,
  startRoot: PhysicalRef,
  pfx: string,
  count: number,
): Promise<PhysicalRef> {
  let root = startRoot
  for (let i = 0; i < count; i++) {
    const key = encoder.encode(`${pfx}${i.toString().padStart(4, "0")}`)
    const value = encoder.encode(`val-${pfx}${i}`)
    root = await btree.put(root, key, value)
  }
  return root
}

async function assertBorrowedMatchesCopied(
  btree: CowBTree,
  root: PhysicalRef,
  tc: { readonly prefix: string; readonly after?: string; readonly limit?: number },
): Promise<void> {
  const pfx = encoder.encode(tc.prefix)
  const after = tc.after ? encoder.encode(tc.after) : undefined
  const copied = await btree.scanPrefix(root, pfx, after, tc.limit)
  const borrowed = await btree.scanPrefixBorrowed(root, pfx, after, tc.limit)
  expect(borrowed.length).toBe(copied.length)
  for (let i = 0; i < copied.length; i++) {
    expect(copyBytes(borrowed[i]!.key)).toEqual(copyBytes(copied[i]!.key))
    expect(copyBytes(borrowed[i]!.value)).toEqual(copyBytes(copied[i]!.value))
  }
}

function makeMemoryBTree(validateKey?: (key: Uint8Array) => void): CowBTree {
  const pages = new Map<bigint, Uint8Array>()
  let nextPbn = 1n
  let nextInc = 1n
  return new CowBTree(
    {
      readNode: async (ref) => {
        const page = pages.get(ref.pbn)
        if (!page) throw new VfsErrnoError(Errno.EIO, "missing page")
        return page
      },
      allocateAndWriteNode: (bytes, incarnation, precomputedCrc) => {
        const pbn = nextPbn++
        pages.set(pbn, new Uint8Array(bytes))
        return { pbn, incarnation, crc: precomputedCrc ?? crc32(bytes, 0, BLOCK_SIZE - 4) }
      },
      nextIncarnation: () => nextInc++,
    },
    validateKey ? { validateKey } : {},
  )
}

describe("co-located data-block CRC verification", () => {
  test("stale CRC after block reuse cannot serve old cached bytes", async () => {
    const rawDisk = new FaultingMemoryDisk()
    const driver = await DiskfsDriver.open(rawDisk, { formatIfEmpty: true, autoGc: false })
    try {
      const dataA = filledPage(0x21)
      const inoA = await createFile(driver, driver.rootInode, "a.bin", dataA)
      // Keep a second live data block in the same extent so GC frees refA.pbn into freeIntervals
      // instead of reclaiming the entire empty data extent.
      await createFile(driver, driver.rootInode, "keep.bin", filledPage(0x77))
      await driver.sync(0n)

      // Read file A to populate dataCache and record verifiedCrc for its PBN.
      expect(await readWholeFile(driver, inoA, BLOCK_SIZE)).toEqual(dataA)
      const live = internals(driver)
      const rawRefA = await live.btree.getRaw(live.roots.fileBlocks, encodeFileBlockKey(inoA, 0n))
      const refA = decodeFileBlock(rawRefA!).ref
      const cachedA = live.dataCache.get(refA.pbn)
      expect(cachedA?.verifiedCrc).toBe(refA.crc >>> 0)

      // Calling readDiskDataBlock with a mismatched ref CRC against an already-verified entry fails.
      const host: DiskReadHelperHost = {
        disk: rawDisk,
        btree: live.btree,
        pendingBlocks: new Map(),
        dataCache: live.dataCache,
        dataCacheLimit: 64,
        syncDiskFault: () => {},
      }
      const wrongRef: PhysicalRef = {
        pbn: refA.pbn,
        incarnation: refA.incarnation,
        crc: (refA.crc ^ 0x1234_5678) >>> 0,
      }
      await expect(readDiskDataBlock(host, wrongRef)).rejects.toBeInstanceOf(CorruptDiskError)

      // Unlink file A, commit, rotate fallback slot, and GC so refA.pbn is freed for reuse.
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.UNLINK,
        parent: driver.rootInode,
        name: encoder.encode("a.bin"),
      })
      await driver.sync(0n)
      await driver.rotateFallbackSlot()
      const gc = await driver.collectGarbage()
      expect(gc.blocksReclaimed).toBeGreaterThan(0n)

      // Allocate file B; verify it reuses the freed data block and never serves stale bytes from A.
      const dataB = filledPage(0x9a)
      const inoB = await createFile(driver, driver.rootInode, "b.bin", dataB)
      const rawRefB = await live.btree.getRaw(live.roots.fileBlocks, encodeFileBlockKey(inoB, 0n))
      const refB = decodeFileBlock(rawRefB!).ref
      expect(refB.pbn).toBe(refA.pbn)
      expect(refB.crc).not.toBe(refA.crc)
      expect(live.dataCache.has(refB.pbn)).toBe(false)

      // Read before sync (pending) and after sync (cached in dataCache).
      expect(await readWholeFile(driver, inoB, BLOCK_SIZE)).toEqual(dataB)
      await driver.sync(0n)
      expect(await readWholeFile(driver, inoB, BLOCK_SIZE)).toEqual(dataB)
      expect(live.dataCache.get(refB.pbn)?.verifiedCrc).toBe(refB.crc >>> 0)

      // A stale reference with refA.crc against the reused PBN is rejected.
      await expect(readDiskDataBlock(host, refA)).rejects.toBeInstanceOf(CorruptDiskError)
    } finally {
      await driver.release()
    }
  })

  test("corrupt prefetched neighbor enters unverified and rejects on first reference", async () => {
    const rawDisk = new FaultingMemoryDisk()
    await rawDisk.provisionExtent(1)
    const block0 = filledPage(0x11)
    const block1Corrupt = filledPage(0x22)
    const expectedBlock1Crc = crc32(block1Corrupt, 0, BLOCK_SIZE)
    block1Corrupt[123] = block1Corrupt[123]! ^ 0xff

    const addr0: BlockAddress = { extent: 1, block: 0 }
    const addr1: BlockAddress = { extent: 1, block: 1 }
    await rawDisk.write(addr0, block0)
    await rawDisk.write(addr1, block1Corrupt)

    const pbn0 = packPbn(addr0)
    const pbn1 = packPbn(addr1)
    const ref0: PhysicalRef = { pbn: pbn0, incarnation: 1n, crc: crc32(block0, 0, BLOCK_SIZE) }
    const ref1: PhysicalRef = { pbn: pbn1, incarnation: 2n, crc: expectedBlock1Crc }

    let readAheadCalls = 0
    const disk = wrapDiskWithHooks(rawDisk, {
      onReadAhead: async () => {
        readAheadCalls++
        return [
          { block: 0, bytes: new Uint8Array(block0) },
          { block: 1, bytes: new Uint8Array(block1Corrupt) },
        ]
      },
    })

    const dataCache = new Map<bigint, CachedDataBlock>()
    const btree = new CowBTree({
      readNode: async () => new Uint8Array(BLOCK_SIZE),
      allocateAndWriteNode: async () => NULL_PHYSICAL_REF,
      nextIncarnation: () => 1n,
    })
    const host: DiskReadHelperHost = {
      disk,
      btree,
      pendingBlocks: new Map(),
      dataCache,
      dataCacheLimit: 64,
      syncDiskFault: () => {},
    }

    // Reading block 0 prefetches block 1 into dataCache with verifiedCrc: undefined.
    const got0 = await readDiskDataBlock(host, ref0)
    expect(got0).toEqual(block0)
    expect(readAheadCalls).toBe(1)
    expect(dataCache.get(pbn0)?.verifiedCrc).toBe(ref0.crc >>> 0)
    expect(dataCache.get(pbn1)?.verifiedCrc).toBeUndefined()

    // First reference to corrupt prefetched neighbor verifies CRC and throws CorruptDiskError.
    await expect(readDiskDataBlock(host, ref1)).rejects.toBeInstanceOf(CorruptDiskError)
    // Failed verification never marks verifiedCrc, so a second attempt also rejects.
    expect(dataCache.get(pbn1)?.verifiedCrc).toBeUndefined()
    await expect(readDiskDataBlock(host, ref1)).rejects.toBeInstanceOf(CorruptDiskError)
  })
})

describe("CowBTree warm-read admission holds and scanPrefixBorrowed", () => {
  test("holdNewReads blocks warm cached reads and registers epoch before waiting", async () => {
    const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
      formatIfEmpty: true,
      autoGc: false,
    })
    try {
      const payload = filledPage(0x55)
      const ino = await createFile(driver, driver.rootInode, "warm.bin", payload)
      await driver.sync(0n)
      // Warm B+tree, inode cache, and dataCache completely.
      expect(await readWholeFile(driver, ino, BLOCK_SIZE)).toEqual(payload)

      const live = internals(driver)
      live.reads.holdNewReads()
      expect(live.reads.busy).toBe(false)

      let lookupDone = false
      let getattrDone = false
      let readRangeDone = false
      let readdirDone = false

      const pLookup = driver
        .lookup(ROOT_CALLER, driver.rootInode, encoder.encode("warm.bin"))
        .then((res) => {
          lookupDone = true
          return res
        })
      const pGetattr = driver.getattr(ROOT_CALLER, ino).then((res) => {
        getattrDone = true
        return res
      })
      const rangeBuf = new Uint8Array(BLOCK_SIZE)
      const pRead = driver.readRange(ROOT_CALLER, ino, 0n, rangeBuf).then((res) => {
        readRangeDone = true
        return res
      })
      const pReaddir = driver.readDirectory(ROOT_CALLER, driver.rootInode, {}, 16).then((res) => {
        readdirDone = true
        return res
      })

      // Epoch registration happened synchronously before awaiting the admission hold.
      expect(live.reads.busy).toBe(true)

      await Promise.resolve()
      await Promise.resolve()
      expect(lookupDone).toBe(false)
      expect(getattrDone).toBe(false)
      expect(readRangeDone).toBe(false)
      expect(readdirDone).toBe(false)

      // Releasing the hold lets every warm cached read complete cleanly.
      live.reads.admitReads()
      const [found, st, nRead, dirPage] = await Promise.all([pLookup, pGetattr, pRead, pReaddir])
      expect(found?.inode.ino).toBe(ino)
      expect(st.size).toBe(BigInt(BLOCK_SIZE))
      expect(nRead).toBe(BLOCK_SIZE)
      expect(new Uint8Array(rangeBuf)).toEqual(new Uint8Array(payload))
      expect(dirPage.entries.length).toBe(1)
      expect(live.reads.busy).toBe(false)
    } finally {
      await driver.release()
    }
  })

  test("scanPrefixBorrowed matches scanPrefix across multi-leaf boundaries and prevents aliasing", async () => {
    const btree = makeMemoryBTree()
    const root = await seedMultiPrefixTree(btree, ["alpha:", "beta:", "gamma:"], 120)

    const cases: readonly { prefix: string; after?: string; limit?: number }[] = [
      { prefix: "" },
      { prefix: "alpha:" },
      { prefix: "beta:" },
      { prefix: "gamma:" },
      { prefix: "beta:", after: "beta:0050", limit: 35 },
      { prefix: "alpha:", after: "alpha:0119", limit: 10 },
      { prefix: "beta:", after: "alpha:0000", limit: 25 },
      { prefix: "delta:" },
      { prefix: "beta:", limit: 0 },
    ]
    for (const tc of cases) {
      await assertBorrowedMatchesCopied(btree, root, tc)
    }

    // Verify non-aliasing through readDiskDirectoryPage and readDiskParentLinks.
    const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
      formatIfEmpty: true,
      autoGc: false,
    })
    try {
      const fileIno = await createFile(driver, driver.rootInode, "first-entry.txt")
      await createFile(driver, driver.rootInode, "second-entry.txt")
      const live = internals(driver)

      const page1 = await readDiskDirectoryPage(
        live.btree,
        live.roots.dirEntries,
        driver.rootInode,
        {},
        1,
      )
      expect(page1.done).toBe(false)
      expect(decoder.decode(page1.entries[0]!.name)).toBe("first-entry.txt")
      expect(decoder.decode(page1.nextCursor!.afterName!)).toBe("first-entry.txt")

      // Mutate returned entry name in place; neither nextCursor nor internal B+tree keys may change.
      page1.entries[0]!.name.fill(0x58)
      expect(decoder.decode(page1.nextCursor!.afterName!)).toBe("first-entry.txt")

      const page2 = await readDiskDirectoryPage(
        live.btree,
        live.roots.dirEntries,
        driver.rootInode,
        page1.nextCursor!,
        10,
      )
      expect(page2.entries.map((e) => decoder.decode(e.name))).toEqual(["second-entry.txt"])

      // Re-reading from start still returns unmutated original name.
      const reread = await readDiskDirectoryPage(
        live.btree,
        live.roots.dirEntries,
        driver.rootInode,
        {},
        10,
      )
      expect(reread.entries.map((e) => decoder.decode(e.name))).toEqual([
        "first-entry.txt",
        "second-entry.txt",
      ])

      const links1 = await readDiskParentLinks(live.btree, live.roots.reverseLinks, fileIno, 4)
      expect(decoder.decode(links1.links[0]!.name)).toBe("first-entry.txt")
      links1.links[0]!.name.fill(0x59)
      const links2 = await readDiskParentLinks(live.btree, live.roots.reverseLinks, fileIno, 4)
      expect(decoder.decode(links2.links[0]!.name)).toBe("first-entry.txt")
    } finally {
      await driver.release()
    }
  })

  test("encodeDiskfsCommitRoot reuses rootPage CRC without mismatch", () => {
    const uuid = new Uint8Array(16).fill(0x42)
    const rootPbn = packPbn({ extent: 0, block: 5 })
    const encoded = encodeDiskfsCommitRoot({
      uuid,
      rootPbn,
      rootIncarnation: 7n,
      activeSlot: 0,
      commitSequence: 3n,
      nextIno: 10n,
      nextIncarnation: 20n,
      mutationSeq: 9n,
      ownerEpoch: 2n,
      allocatedBlocks: 12n,
      highWaterMark: 12n,
      roots: createEmptyRoots(),
    })

    const expectedCrc = crc32(encoded.rootPage, 0, BLOCK_SIZE - 4)
    const pageView = new DataView(encoded.rootPage.buffer, encoded.rootPage.byteOffset)
    expect(pageView.getUint32(BLOCK_SIZE - 4, true)).toBe(expectedCrc)

    const env = decodeSuperblockSlot(encoded.slotBytes)
    expect(env).not.toBeUndefined()
    expect(env!.rootRef.crc).toBe(expectedCrc)
    const decoded = decodeRootRecord(encoded.rootPage, env!.rootRef)
    expect(decoded.incarnation).toBe(7n)
    expect(decoded.nextIno).toBe(10n)
    expect(encoded.targetSlot).toBe(1)
    expect(encoded.nextSequence).toBe(4n)
  })

  test("truncated or malformed keys in CRC-valid leaves raise CorruptDiskError", async () => {
    const rawDisk = new FaultingMemoryDisk()
    await rawDisk.provisionExtent(1)
    const blockBytes = filledPage(0x6d)
    const blockAddr: BlockAddress = { extent: 1, block: 0 }
    await rawDisk.write(blockAddr, blockBytes)
    const blockRef: PhysicalRef = {
      pbn: packPbn(blockAddr),
      incarnation: 1n,
      crc: crc32(blockBytes, 0, BLOCK_SIZE),
    }

    const btree = makeMemoryBTree(validateDiskfsKey)
    const ino = 7n
    const malformedFileRoot = await btree.put(
      NULL_PHYSICAL_REF,
      encodeFileBlockPrefix(ino),
      encodeFileBlock({ ref: blockRef }),
    )
    btree.clearCache()

    expect(() => decodeFileBlockPage(encodeFileBlockPrefix(ino))).toThrow(CorruptDiskError)
    expect(() => decodeU64Key(new Uint8Array(5), KeyTag.FREE_INTERVAL)).toThrow(CorruptDiskError)
    expect(() =>
      decodeU64Key(encodeU64Key(KeyTag.RESERVED_INTERVAL, 7n), KeyTag.FREE_INTERVAL),
    ).toThrow(CorruptDiskError)
    expect(() => validateDiskfsKey(new Uint8Array([99, 0, 0, 0, 0, 0, 0, 0, 1]))).toThrow(
      CorruptDiskError,
    )

    const host: DiskReadHelperHost = {
      disk: rawDisk,
      btree,
      pendingBlocks: new Map(),
      dataCache: new Map(),
      dataCacheLimit: 64,
      syncDiskFault: () => {},
    }
    const inode: DiskInode = {
      ino,
      generation: 1n,
      kind: NodeKinds.FILE,
      mode: 0o644,
      uid: 0,
      gid: 0,
      nlink: 1n,
      size: BigInt(BLOCK_SIZE * 2),
      blocks: 16n,
      atimeNs: 0n,
      mtimeNs: 0n,
      ctimeNs: 0n,
      contentVersion: 1n,
      metadataVersion: 1n,
      dirRevision: 0n,
      inodeSealed: false,
      treeSealed: false,
    }

    // Both 4 KiB single-page lookup and 8 KiB prefix-scan read reject the CRC-valid leaf with
    // a malformed prefix-only fileBlock key on cold decode.
    const onePage = new Uint8Array(BLOCK_SIZE).fill(0xff)
    await expect(
      readDiskFileRange(host, inode, malformedFileRoot, 0n, onePage),
    ).rejects.toBeInstanceOf(CorruptDiskError)
    btree.clearCache()
    const twoPages = new Uint8Array(BLOCK_SIZE * 2)
    await expect(
      readDiskFileRange(host, inode, malformedFileRoot, 0n, twoPages),
    ).rejects.toBeInstanceOf(CorruptDiskError)

    // A genuine sparse hole (valid page 1 present, page 0 absent) still reads back as zeros.
    const sparseRoot = await btree.put(
      NULL_PHYSICAL_REF,
      encodeFileBlockKey(ino, 1n),
      encodeFileBlock({ ref: blockRef }),
    )
    btree.clearCache()
    const holePage = new Uint8Array(BLOCK_SIZE).fill(0xff)
    expect(await readDiskFileRange(host, inode, sparseRoot, 0n, holePage)).toBe(BLOCK_SIZE)
    expect(holePage.every((b) => b === 0)).toBe(true)

    // Loading a CRC-valid RESERVED_INTERVAL key through the free tree (and vice versa) rejects.
    const wrongFreeRoot = await btree.put(
      NULL_PHYSICAL_REF,
      encodeU64Key(KeyTag.RESERVED_INTERVAL, 7n),
      encodeFreeIntervalCount(1n),
    )
    const wrongReservedRoot = await btree.put(
      NULL_PHYSICAL_REF,
      encodeU64Key(KeyTag.FREE_INTERVAL, 7n),
      encodeFreeIntervalCount(1n),
    )
    btree.clearCache()
    const checkAlloc = new DiskfsAllocator()
    await expect(
      checkAlloc.loadFromTrees(btree, NULL_PHYSICAL_REF, wrongFreeRoot, NULL_PHYSICAL_REF, 8n, 8n),
    ).rejects.toBeInstanceOf(CorruptDiskError)
    await expect(
      checkAlloc.loadFromTrees(
        btree,
        NULL_PHYSICAL_REF,
        NULL_PHYSICAL_REF,
        wrongReservedRoot,
        8n,
        8n,
      ),
    ).rejects.toBeInstanceOf(CorruptDiskError)

    // Prefix-only and length-mismatched directory entry keys in CRC-valid leaves reject.
    const dirVal = encodeDirEntry({ targetIno: 9n, entryVersion: 1n, kind: NodeKinds.FILE })
    const malformedDirPrefixRoot = await btree.put(
      NULL_PHYSICAL_REF,
      encodeDirEntryPrefix(1n),
      dirVal,
    )
    btree.clearCache()
    await expect(
      readDiskDirectoryPage(btree, malformedDirPrefixRoot, 1n, {}, 16),
    ).rejects.toBeInstanceOf(CorruptDiskError)

    const validDirKey = encodeDirEntryKey(1n, encoder.encode("abcd"))
    const truncatedDirKey = validDirKey.slice(0, validDirKey.byteLength - 2)
    const malformedDirLenRoot = await btree.put(NULL_PHYSICAL_REF, truncatedDirKey, dirVal)
    btree.clearCache()
    await expect(
      readDiskDirectoryPage(btree, malformedDirLenRoot, 1n, {}, 16),
    ).rejects.toBeInstanceOf(CorruptDiskError)

    // Prefix-only and length-mismatched reverse-link keys in CRC-valid leaves reject.
    const malformedLinkPrefixRoot = await btree.put(
      NULL_PHYSICAL_REF,
      encodeReverseLinkPrefix(ino),
      new Uint8Array(0),
    )
    btree.clearCache()
    await expect(
      readDiskParentLinks(btree, malformedLinkPrefixRoot, ino, 8),
    ).rejects.toBeInstanceOf(CorruptDiskError)

    const validLinkKey = encodeReverseLinkKey(ino, 1n, encoder.encode("file.txt"))
    const truncatedLinkKey = validLinkKey.slice(0, validLinkKey.byteLength - 3)
    const malformedLinkLenRoot = await btree.put(
      NULL_PHYSICAL_REF,
      truncatedLinkKey,
      new Uint8Array(0),
    )
    btree.clearCache()
    await expect(readDiskParentLinks(btree, malformedLinkLenRoot, ino, 8)).rejects.toBeInstanceOf(
      CorruptDiskError,
    )
  })
})

describe("nested-savepoint allocator rollback", () => {
  const noOpProvision = (): void => {}
  const maxBlocks = BigInt(8 * BLOCKS_PER_EXTENT)

  function seededAllocator(): { allocator: DiskfsAllocator; freePbn1: bigint; freePbn2: bigint } {
    const allocator = new DiskfsAllocator()
    allocator.registerExtent(0, EXTENT_GROUP_METADATA)
    // Bump 4 blocks in extent 0, then free blocks 0 and 2 so freeIntervals has 2 intervals.
    for (let i = 0; i < 4; i++) {
      const pbn = allocator.allocatePbn(
        { group: EXTENT_GROUP_METADATA },
        maxBlocks,
        maxBlocks,
        noOpProvision,
      )
      expect(typeof pbn).toBe("bigint")
    }
    const freePbn1 = packPbn({ extent: 0, block: 0 })
    const freePbn2 = packPbn({ extent: 0, block: 2 })
    allocator.applyCommittedGcFree([
      { startPbn: freePbn1, blockCount: 1n },
      { startPbn: freePbn2, blockCount: 1n },
    ])
    return { allocator, freePbn1, freePbn2 }
  }

  test("inner-ok / outer-fail restores both inner and outer free pops and extent growth", () => {
    const { allocator, freePbn1, freePbn2 } = seededAllocator()
    const baseAllocated = allocator.currentAllocatedBlocks
    const baseHwm = allocator.currentHighWaterMark
    expect(allocator.freeBlockCount).toBe(2n)

    allocator.beginSavepoint()
    const outerFree = allocator.allocatePbn(
      { group: EXTENT_GROUP_METADATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    expect(outerFree).toBe(freePbn1)

    allocator.beginSavepoint()
    const innerFree = allocator.allocatePbn(
      { group: EXTENT_GROUP_METADATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    expect(innerFree).toBe(freePbn2)
    // Force a bump in extent 0 and create a new data extent 1 inside the inner savepoint.
    const innerMetaBump = allocator.allocatePbn(
      { group: EXTENT_GROUP_METADATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    const innerDataBump = allocator.allocatePbn(
      { group: EXTENT_GROUP_DATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    expect(unpackPbn(innerMetaBump as bigint).extent).toBe(0)
    expect(unpackPbn(innerDataBump as bigint).extent).toBe(1)
    allocator.commitSavepoint()

    // Outer fails: both inner and outer mutations must roll back completely.
    allocator.rollbackSavepoint({
      preserveHighWater: false,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
    })

    expect(allocator.freeBlockCount).toBe(2n)
    expect(allocator.listFreeIntervals()).toEqual([
      { startPbn: freePbn1, blockCount: 1n },
      { startPbn: freePbn2, blockCount: 1n },
    ])
    expect(allocator.currentAllocatedBlocks).toBe(baseAllocated)
    expect(allocator.currentHighWaterMark).toBe(baseHwm)
    expect(allocator.getExtent(1)).toBeUndefined()
    expect(allocator.isDirty).toBe(true)
  })

  test("inner-fail / outer-ok rolls back only inner allocations while keeping outer work", () => {
    const { allocator, freePbn1, freePbn2 } = seededAllocator()

    allocator.beginSavepoint()
    const outerFree = allocator.allocatePbn(
      { group: EXTENT_GROUP_METADATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    expect(outerFree).toBe(freePbn1)
    const afterOuterAllocated = allocator.currentAllocatedBlocks

    allocator.beginSavepoint()
    const innerFree = allocator.allocatePbn(
      { group: EXTENT_GROUP_METADATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    expect(innerFree).toBe(freePbn2)
    const innerData = allocator.allocatePbn(
      { group: EXTENT_GROUP_DATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    expect(unpackPbn(innerData as bigint).extent).toBe(1)
    allocator.rollbackSavepoint({
      preserveHighWater: false,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
    })

    // Only innerFree is back in freeIntervals; outerFree stays allocated; extent 1 is gone.
    expect(allocator.freeBlockCount).toBe(1n)
    expect(allocator.listFreeIntervals()).toEqual([{ startPbn: freePbn2, blockCount: 1n }])
    expect(allocator.currentAllocatedBlocks).toBe(afterOuterAllocated)
    expect(allocator.getExtent(1)).toBeUndefined()

    // Outer succeeds cleanly.
    allocator.commitSavepoint()
    expect(allocator.freeBlockCount).toBe(1n)
    expect(allocator.listFreeIntervals()).toEqual([{ startPbn: freePbn2, blockCount: 1n }])
  })

  test("inner rollback with preserveHighWater bubbles extent undo to outer rollback after pin drops", () => {
    const allocator = new DiskfsAllocator()
    allocator.registerExtent(0, EXTENT_GROUP_METADATA)
    const metaPbn = allocator.allocatePbn(
      { group: EXTENT_GROUP_METADATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    expect(metaPbn).toBe(0n)
    expect(allocator.currentAllocatedBlocks).toBe(1n)
    expect(allocator.currentHighWaterMark).toBe(1n)

    allocator.beginSavepoint()
    allocator.beginSavepoint()
    const dataPbn = allocator.allocatePbn(
      { group: EXTENT_GROUP_DATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    expect(dataPbn).toBe(BigInt(BLOCKS_PER_EXTENT))

    // Inner rollback runs while a pin forces preserveHighWater: extent 1 stays temporarily.
    allocator.rollbackSavepoint({
      preserveHighWater: true,
      minAllocatedBlocks: 2n,
      minHighWaterMark: BigInt(BLOCKS_PER_EXTENT + 1),
    })
    expect(allocator.currentAllocatedBlocks).toBe(2n)
    expect(allocator.currentHighWaterMark).toBe(BigInt(BLOCKS_PER_EXTENT + 1))

    // Pin drops before outer rollback: outer rollback must restore both counts and drop extent 1.
    allocator.rollbackSavepoint({
      preserveHighWater: false,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
    })
    expect(allocator.currentAllocatedBlocks).toBe(1n)
    expect(allocator.currentHighWaterMark).toBe(1n)
    expect(allocator.getExtent(1)).toBeUndefined()
  })

  test("inner rollback with pinned free PBN bubbles free-block undo to outer rollback after pin drops", () => {
    const { allocator, freePbn1, freePbn2 } = seededAllocator()

    allocator.beginSavepoint()
    allocator.beginSavepoint()
    const popped = allocator.allocatePbn(
      { group: EXTENT_GROUP_METADATA },
      maxBlocks,
      maxBlocks,
      noOpProvision,
    )
    expect(popped).toBe(freePbn1)

    // Inner rollback excludes freePbn1 while an active pin holds it.
    allocator.rollbackSavepoint({
      preserveHighWater: false,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
      pinnedPbns: [freePbn1],
    })
    expect(allocator.freeBlockCount).toBe(1n)
    expect(allocator.listFreeIntervals()).toEqual([{ startPbn: freePbn2, blockCount: 1n }])

    // Pin drops before outer rollback: outer rollback must make freePbn1 available again.
    allocator.rollbackSavepoint({
      preserveHighWater: false,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
    })
    expect(allocator.freeBlockCount).toBe(2n)
    expect(allocator.listFreeIntervals()).toEqual([
      { startPbn: freePbn1, blockCount: 1n },
      { startPbn: freePbn2, blockCount: 1n },
    ])
  })

  test("nested rollback restores reservedBlocks in exact original order after pin drops", async () => {
    const btree = makeMemoryBTree(validateDiskfsKey)
    const reservedRoot = await btree.put(
      NULL_PHYSICAL_REF,
      encodeU64Key(KeyTag.RESERVED_INTERVAL, 2n),
      encodeFreeIntervalCount(6n),
    )

    const savepointAlloc = new DiskfsAllocator()
    const snapshotAlloc = new DiskfsAllocator()
    await savepointAlloc.loadFromTrees(
      btree,
      NULL_PHYSICAL_REF,
      NULL_PHYSICAL_REF,
      reservedRoot,
      8n,
      8n,
    )
    await snapshotAlloc.loadFromTrees(
      btree,
      NULL_PHYSICAL_REF,
      NULL_PHYSICAL_REF,
      reservedRoot,
      8n,
      8n,
    )
    savepointAlloc.registerExtent(0, EXTENT_GROUP_METADATA)
    snapshotAlloc.registerExtent(0, EXTENT_GROUP_METADATA)

    const outerSnap = snapshotAlloc.captureSnapshot()
    expect(savepointAlloc.captureSnapshot().reservedBlocks).toEqual([2n, 3n, 4n, 5n, 6n, 7n])

    savepointAlloc.beginSavepoint()
    savepointAlloc.beginSavepoint()
    // Inner rollback runs while PBN 3 is pinned: PBN 3 is temporarily excluded.
    savepointAlloc.rollbackSavepoint({
      preserveHighWater: false,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
      pinnedPbns: [3n],
    })
    expect(savepointAlloc.captureSnapshot().reservedBlocks).toEqual([2n, 4n, 5n, 6n, 7n])

    // Pin 3 drops before outer rollback: exact original order must be restored.
    savepointAlloc.rollbackSavepoint({
      preserveHighWater: false,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
    })
    snapshotAlloc.restoreSnapshot(outerSnap, {
      preserveHighWater: false,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
    })
    expect(savepointAlloc.captureSnapshot().reservedBlocks).toEqual([2n, 3n, 4n, 5n, 6n, 7n])
    expect(savepointAlloc.captureSnapshot().reservedBlocks).toEqual(
      snapshotAlloc.captureSnapshot().reservedBlocks,
    )

    // Subsequent commit consumes reserve blocks in identical order to captureSnapshot restoration.
    const makeAllocatorBackedBTree = (alloc: DiskfsAllocator, allocated: bigint[]): CowBTree => {
      const pages = new Map<bigint, Uint8Array>()
      let nextInc = 1n
      return new CowBTree(
        {
          readNode: async (ref) => {
            const page = pages.get(ref.pbn)
            if (!page) throw new VfsErrnoError(Errno.EIO, "missing page")
            return page
          },
          allocateAndWriteNode: async (bytes, incarnation, precomputedCrc) => {
            const pbn = await alloc.allocatePbn(
              { group: EXTENT_GROUP_METADATA },
              maxBlocks,
              maxBlocks,
              noOpProvision,
            )
            allocated.push(pbn)
            pages.set(pbn, new Uint8Array(bytes))
            return { pbn, incarnation, crc: precomputedCrc ?? crc32(bytes, 0, BLOCK_SIZE - 4) }
          },
          nextIncarnation: () => nextInc++,
        },
        { validateKey: validateDiskfsKey },
      )
    }

    const spConsumed: bigint[] = []
    const snapConsumed: bigint[] = []
    const spCommit = await savepointAlloc.prepareAndSerializeCommit({
      btree: makeAllocatorBackedBTree(savepointAlloc, spConsumed),
      existingExtentsRoot: NULL_PHYSICAL_REF,
      existingFreeRoot: NULL_PHYSICAL_REF,
      excludeExtents: undefined,
      maxBlocks,
      pendingGcFree: undefined,
      ensureExtentProvisioned: noOpProvision,
    })
    const snapCommit = await snapshotAlloc.prepareAndSerializeCommit({
      btree: makeAllocatorBackedBTree(snapshotAlloc, snapConsumed),
      existingExtentsRoot: NULL_PHYSICAL_REF,
      existingFreeRoot: NULL_PHYSICAL_REF,
      excludeExtents: undefined,
      maxBlocks,
      pendingGcFree: undefined,
      ensureExtentProvisioned: noOpProvision,
    })
    expect(spConsumed).toEqual(snapConsumed)
    expect(spCommit.rootPbn).toBe(snapCommit.rootPbn)
    expect(savepointAlloc.captureSnapshot().reservedBlocks).toEqual(
      snapshotAlloc.captureSnapshot().reservedBlocks,
    )
  })

  test("pin + rollback + reuse preserves minPinnedAllocation floor and pinned blocks", async () => {
    const rawDisk = new FaultingMemoryDisk()
    let failProvision = false
    const disk = wrapDiskWithHooks(rawDisk, {
      onProvisionExtent: async (extentId) => {
        if (failProvision && extentId > 0) {
          throw new VfsErrnoError(Errno.ENOSPC, "injected extent provision failure")
        }
      },
    })
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    try {
      const original = filledPage(0x73)
      const ino = await createFile(driver, driver.rootInode, "pinned.bin", original)
      // Pin the uncommitted revision before sync!
      const revision = await driver.captureRevision(ROOT_CALLER, ino)
      const pinnedAllocatedFloor = driver.currentAllocatedBlocks
      const live = internals(driver)
      const pinnedHwmFloor = live.allocator.currentHighWaterMark

      // Trigger a failing write op (invalid negative offset after allocating? Better: write huge
      // into a new file that hits ENOSPC via injected provisionExtent failure on a new extent, OR
      // test directly with allocator floor + driver apply failure).
      // Use a small maxBlocks volume? Even cleaner: write a large payload exceeding an extent so
      // it allocates blocks and then fails when provisioning the next extent!
      failProvision = true
      const multiExtentBytes = new Uint8Array((BLOCKS_PER_EXTENT + 2) * BLOCK_SIZE).fill(0xbb)
      await expect(
        createFile(driver, driver.rootInode, "will-fail.bin", multiExtentBytes),
      ).rejects.toBeInstanceOf(VfsErrnoError)
      failProvision = false

      // Allocation floor and high-water mark never regressed below the pinned revision's floor.
      expect(driver.currentAllocatedBlocks).toBeGreaterThanOrEqual(pinnedAllocatedFloor)
      expect(live.allocator.currentHighWaterMark).toBeGreaterThanOrEqual(pinnedHwmFloor)
      // Pinned blocks were not returned to freeIntervals.
      expect(driver.freeBlockCount).toBe(0n)

      // Subsequent write allocates fresh blocks and never corrupts the pinned revision.
      const replacement = filledPage(0x44)
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: ino,
        offset: 0n,
        bytes: replacement,
        append: false,
      })
      const [pinnedBytes] = await driver.readPages(revision, 0n, 1)
      expect(pinnedBytes).toEqual(original)
      expect(await readWholeFile(driver, ino, BLOCK_SIZE)).toEqual(replacement)
      driver.releaseRevision(revision)
    } finally {
      await driver.release()
    }
  })

  test("suspended writer + warm reader sees consistent pre-op snapshot across rollback", async () => {
    const rawDisk = new FaultingMemoryDisk()
    let provisionStarted!: () => void
    const provisionStartedP = new Promise<void>((r) => {
      provisionStarted = r
    })
    let finishProvision!: (err?: Error) => void
    const provisionGate = new Promise<void>((resolve, reject) => {
      finishProvision = (err) => (err ? reject(err) : resolve())
    })
    let interceptExtent = -1

    const disk = wrapDiskWithHooks(rawDisk, {
      onProvisionExtent: async (extentId) => {
        if (extentId !== interceptExtent) return
        provisionStarted()
        await provisionGate
      },
    })
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    try {
      const initial = filledPage(0x31)
      const ino = await createFile(driver, driver.rootInode, "steady.bin", initial)
      await driver.sync(0n)
      // Warm caches completely.
      expect(await readWholeFile(driver, ino, BLOCK_SIZE)).toEqual(initial)

      // Next fresh data extent allocation will suspend inside provisionExtent.
      const nextExt = internals(driver).allocator.listExtents().length
      interceptExtent = nextExt

      // Single atomic WRITE op overwrites steady.bin and triggers provisioning of `nextExt` mid-op.
      const writerPromise = driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: ino,
        offset: 0n,
        bytes: new Uint8Array((BLOCKS_PER_EXTENT + 1) * BLOCK_SIZE).fill(0xee),
        append: false,
      })
      await provisionStartedP

      // Warm reader runs while writer is suspended mid-op: must see exact pre-op snapshot.
      const statWhileSuspended = await driver.getattr(ROOT_CALLER, ino)
      expect(statWhileSuspended.size).toBe(BigInt(BLOCK_SIZE))
      expect(await readWholeFile(driver, ino, BLOCK_SIZE)).toEqual(initial)

      // Abort the suspended writer -> savepoint rolls back cleanly.
      finishProvision(new VfsErrnoError(Errno.ENOSPC, "aborted provision"))
      await expect(writerPromise).rejects.toBeInstanceOf(VfsErrnoError)

      const statAfterRollback = await driver.getattr(ROOT_CALLER, ino)
      expect(statAfterRollback.size).toBe(BigInt(BLOCK_SIZE))
      expect(await readWholeFile(driver, ino, BLOCK_SIZE)).toEqual(initial)
    } finally {
      finishProvision(new VfsErrnoError(Errno.ENOSPC, "cleanup"))
      await driver.release()
    }
  })

  test("barrier-fail-during-provision preserves high-water on rollback and faults cleanly", async () => {
    const rawDisk = new FaultingMemoryDisk()
    let holdNextPublish = false
    let publishEntered!: () => void
    const publishEnteredP = new Promise<void>((r) => {
      publishEntered = r
    })
    let failBarrier!: (err: Error) => void
    const barrierGate = new Promise<void>((_resolve, reject) => {
      failBarrier = reject
    })

    let holdProvision = false
    let provisionEntered!: () => void
    const provisionEnteredP = new Promise<void>((r) => {
      provisionEntered = r
    })
    let settleProvision!: (err?: Error) => void
    const provisionGate = new Promise<void>((resolve, reject) => {
      settleProvision = (err) => (err ? reject(err) : resolve())
    })

    const disk = wrapDiskWithHooks(rawDisk, {
      onPublishRoot: async (seq, slot, bytes) => {
        if (!holdNextPublish) return rawDisk.publishRoot(seq, slot, bytes)
        holdNextPublish = false
        publishEntered()
        await barrierGate
      },
      onProvisionExtent: async () => {
        if (!holdProvision) return
        holdProvision = false
        provisionEntered()
        await provisionGate
      },
    })

    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    try {
      const seedIno = await createFile(driver, driver.rootInode, "seed.bin", filledPage(0x10))
      await driver.sync(0n)

      // Start a dirty write + off-chain sync barrier that will stay in flight.
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: seedIno,
        offset: 0n,
        bytes: filledPage(0x20),
        append: false,
      })
      holdNextPublish = true
      const syncPromise = driver.sync(0n)
      const syncErrorPromise = syncPromise.then(
        () => undefined,
        (err: unknown) => err,
      )
      await publishEnteredP

      // While barrier #1 is in flight, start mutation #2 that provisions a new extent and suspends.
      holdProvision = true
      const op2Promise = driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: seedIno,
        offset: 0n,
        bytes: new Uint8Array((BLOCKS_PER_EXTENT + 1) * BLOCK_SIZE).fill(0xcc),
        append: false,
      })
      const op2ErrorPromise = op2Promise.then(
        () => undefined,
        (err: unknown) => err,
      )
      await provisionEnteredP
      const hwmDuringProvision = internals(driver).allocator.currentHighWaterMark

      // Barrier #1 fails WHILE op #2 is suspended inside provisionExtent!
      failBarrier(new VfsErrnoError(Errno.EIO, "injected barrier failure"))
      // Let landBarrier's catch block mark publicationFaulted before op #2 resumes.
      await Promise.resolve()
      await Promise.resolve()

      // Now provisionExtent fails -> op #2 rolls back savepoint under publicationFaulted=true,
      // releasing commitChain so syncPromise can complete its fault rollback too.
      settleProvision(new VfsErrnoError(Errno.EIO, "provision failed after barrier fault"))
      expect(await op2ErrorPromise).toBeInstanceOf(VfsErrnoError)
      expect(await syncErrorPromise).toBeInstanceOf(VfsErrnoError)

      // High-water mark was preserved (not shrunk) on faulted rollback.
      expect(internals(driver).allocator.currentHighWaterMark).toBeGreaterThanOrEqual(
        hwmDuringProvision,
      )
      // Subsequent sync/apply see the fault cleanly without corrupting allocator state.
      await expect(driver.sync(0n)).rejects.toBeInstanceOf(VfsErrnoError)
      await expect(createFile(driver, driver.rootInode, "after-fault.bin")).rejects.toBeInstanceOf(
        VfsErrnoError,
      )
    } finally {
      settleProvision(new VfsErrnoError(Errno.EIO, "cleanup"))
      await driver.release().catch(() => undefined)
    }
  })
})
