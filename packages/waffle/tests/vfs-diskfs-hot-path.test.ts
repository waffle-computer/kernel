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
  type ExtentLocalityGroup,
} from "../vfs/diskfs/codec.js"
import { encodeDiskfsCommitRoot } from "../vfs/diskfs/commit/commit-root.js"
import { crc32 } from "../vfs/diskfs/crc32.js"
import { FaultingMemoryDisk, type ExtentDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import {
  runDiskfsPublicOp,
  type DiskfsPublicCommitHost,
} from "../vfs/diskfs/commit/public-commit.js"
import { runWithOpRollback } from "../vfs/diskfs/op-undo.js"
import { VfsEngine } from "../vfs/engine.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import type { WatchBatch } from "../vfs/types.js"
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

/** One-hop async barrier wait matching `disk.publishRoot` -> `landBarrier` catch timing. */
async function awaitBarrierOneHop(gate: Promise<void>, onFault: () => void): Promise<void> {
  const forward = async () => {
    await gate
  }
  try {
    await forward()
  } catch {
    onFault()
  }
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
    readonly onPublishRoot?: (
      expectedSeq: bigint,
      slot: 0 | 1,
      slotBytes: Uint8Array,
    ) => Promise<void>
    readonly onRead?: (address: BlockAddress) => Promise<void>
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
    read: async (addr, into) => {
      await hooks.onRead?.(addr)
      return inner.read(addr, into)
    },
    ...(hooks.onReadAhead ? { readAhead: hooks.onReadAhead } : {}),
    write: (addr, bytes) => inner.write(addr, bytes),
    writeBatch: inner.writeBatch.bind(inner),
    publishRoot: (seq, slot, bytes) =>
      hooks.onPublishRoot
        ? hooks.onPublishRoot(seq, slot, bytes)
        : inner.publishRoot(seq, slot, bytes),
    provisionExtent: (extentId) => inner.provisionExtent(extentId),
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
      borrowedBlocks: 0,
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
  const maxBlocks = BigInt(8 * BLOCKS_PER_EXTENT)

  function seededAllocator(): { allocator: DiskfsAllocator; freePbn1: bigint; freePbn2: bigint } {
    const allocator = new DiskfsAllocator()
    allocator.registerExtent(0, EXTENT_GROUP_METADATA)
    // Bump 4 blocks in extent 0, then free blocks 0 and 2 so freeIntervals has 2 intervals.
    for (let i = 0; i < 4; i++) {
      const pbn = allocator.allocatePbn({ group: EXTENT_GROUP_METADATA }, maxBlocks, maxBlocks)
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

  test("restoring an allocator snapshot excludes written tails and discarded extents from room", () => {
    const allocator = new DiskfsAllocator()
    const allocate = (group: ExtentLocalityGroup) =>
      unpackPbn(allocator.allocatePbn({ group }, maxBlocks, maxBlocks))
    allocator.noteWritten([allocate(EXTENT_GROUP_METADATA)])
    const saved = allocator.captureSnapshot()
    allocator.noteWritten([allocate(EXTENT_GROUP_METADATA), allocate(EXTENT_GROUP_DATA)])
    expect(allocator.blocksOnDisk).toBe(3)
    allocator.restoreSnapshot(saved, {
      preserveHighWater: false,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
    })
    expect(allocator.blocksOnDisk).toBe(1)
  })

  test("inner-ok / outer-fail restores both inner and outer free pops and extent growth", () => {
    const { allocator, freePbn1, freePbn2 } = seededAllocator()
    const baseAllocated = allocator.currentAllocatedBlocks
    const baseHwm = allocator.currentHighWaterMark
    expect(allocator.freeBlockCount).toBe(2n)

    allocator.beginSavepoint()
    const outerFree = allocator.allocatePbn({ group: EXTENT_GROUP_METADATA }, maxBlocks, maxBlocks)
    expect(outerFree).toBe(freePbn1)

    allocator.beginSavepoint()
    const innerFree = allocator.allocatePbn({ group: EXTENT_GROUP_METADATA }, maxBlocks, maxBlocks)
    expect(innerFree).toBe(freePbn2)
    // Force a bump in extent 0 and create a new data extent 1 inside the inner savepoint.
    const innerMetaBump = allocator.allocatePbn(
      { group: EXTENT_GROUP_METADATA },
      maxBlocks,
      maxBlocks,
    )
    const innerDataBump = allocator.allocatePbn({ group: EXTENT_GROUP_DATA }, maxBlocks, maxBlocks)
    expect(unpackPbn(innerMetaBump).extent).toBe(0)
    expect(unpackPbn(innerDataBump).extent).toBe(1)
    allocator.commitSavepoint()

    // Outer fails: both inner and outer mutations must roll back completely.
    allocator.rollbackSavepoint()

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
    const outerFree = allocator.allocatePbn({ group: EXTENT_GROUP_METADATA }, maxBlocks, maxBlocks)
    expect(outerFree).toBe(freePbn1)
    const afterOuterAllocated = allocator.currentAllocatedBlocks

    allocator.beginSavepoint()
    const innerFree = allocator.allocatePbn({ group: EXTENT_GROUP_METADATA }, maxBlocks, maxBlocks)
    expect(innerFree).toBe(freePbn2)
    const innerData = allocator.allocatePbn({ group: EXTENT_GROUP_DATA }, maxBlocks, maxBlocks)
    expect(unpackPbn(innerData).extent).toBe(1)
    allocator.rollbackSavepoint()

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

  test("nested rollback restores reservedBlocks in exact original order", async () => {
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
    savepointAlloc.rollbackSavepoint()
    savepointAlloc.rollbackSavepoint()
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
            const pbn = alloc.allocatePbn({ group: EXTENT_GROUP_METADATA }, maxBlocks, maxBlocks)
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
      reuseFirst: false,
    })
    const snapCommit = await snapshotAlloc.prepareAndSerializeCommit({
      btree: makeAllocatorBackedBTree(snapshotAlloc, snapConsumed),
      existingExtentsRoot: NULL_PHYSICAL_REF,
      existingFreeRoot: NULL_PHYSICAL_REF,
      excludeExtents: undefined,
      maxBlocks,
      pendingGcFree: undefined,
      reuseFirst: false,
    })
    expect(spConsumed).toEqual(snapConsumed)
    expect(spCommit.rootPbn).toBe(snapCommit.rootPbn)
    expect(savepointAlloc.captureSnapshot().reservedBlocks).toEqual(
      snapshotAlloc.captureSnapshot().reservedBlocks,
    )
  })

  test("pin + rollback + reuse preserves minPinnedAllocation floor and pinned blocks", async () => {
    const rawDisk = new FaultingMemoryDisk()
    const driver = await DiskfsDriver.open(rawDisk, {
      formatIfEmpty: true,
      autoGc: false,
      maxBlocks: BigInt(2 * BLOCKS_PER_EXTENT),
    })
    try {
      const original = filledPage(0x73)
      const ino = await createFile(driver, driver.rootInode, "pinned.bin", original)
      // Pin the uncommitted revision before sync!
      const revision = await driver.captureRevision(ROOT_CALLER, ino)
      const pinnedAllocatedFloor = driver.currentAllocatedBlocks
      const live = internals(driver)
      const pinnedHwmFloor = live.allocator.currentHighWaterMark

      // A write that fills the volume allocates blocks and then finds no more.
      const multiExtentBytes = new Uint8Array(2 * BLOCKS_PER_EXTENT * BLOCK_SIZE).fill(0xbb)
      await expect(
        createFile(driver, driver.rootInode, "will-fail.bin", multiExtentBytes),
      ).rejects.toBeInstanceOf(VfsErrnoError)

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
    const { promise: readHeld, resolve: noteReadHeld } = Promise.withResolvers<void>()
    const { promise: readGate, reject: failRead } = Promise.withResolvers<void>()
    readGate.catch(() => undefined)
    let readsUntilHeld = Number.POSITIVE_INFINITY

    const disk = wrapDiskWithHooks(rawDisk, {
      onRead: async () => {
        if (--readsUntilHeld !== 0) return
        noteReadHeld()
        await readGate
      },
    })
    const driver = await DiskfsDriver.open(disk, {
      formatIfEmpty: true,
      autoGc: false,
      dataCacheLimit: 1,
    })
    try {
      const size = 2 * BLOCK_SIZE
      const initial = new Uint8Array(size)
      initial.set(filledPage(0x31))
      initial.set(filledPage(0x32), BLOCK_SIZE)
      const ino = await createFile(driver, driver.rootInode, "steady.bin", initial)
      await driver.sync(0n)
      expect(await readWholeFile(driver, ino, size)).toEqual(initial)

      // The write keeps part of both blocks, so it reads each, and stops at the second.
      const before = driver.currentAllocatedBlocks
      readsUntilHeld = 2
      const writerPromise = driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: ino,
        offset: 16n,
        bytes: new Uint8Array(BLOCK_SIZE).fill(0xee),
        append: false,
      })
      await readHeld
      expect(driver.currentAllocatedBlocks).toBeGreaterThan(before)

      // Warm reader runs while writer is suspended mid-op: must see exact pre-op snapshot.
      const statWhileSuspended = await driver.getattr(ROOT_CALLER, ino)
      expect(statWhileSuspended.size).toBe(BigInt(size))
      expect(await readWholeFile(driver, ino, size)).toEqual(initial)

      // Abort the suspended writer -> savepoint rolls back cleanly.
      failRead(new VfsErrnoError(Errno.EIO, "aborted read"))
      await expect(writerPromise).rejects.toBeInstanceOf(VfsErrnoError)

      const statAfterRollback = await driver.getattr(ROOT_CALLER, ino)
      expect(statAfterRollback.size).toBe(BigInt(size))
      expect(await readWholeFile(driver, ino, size)).toEqual(initial)
    } finally {
      failRead(new VfsErrnoError(Errno.EIO, "cleanup"))
      await driver.release()
    }
  })

  test("a barrier that fails during an operation keeps the barrier's blocks on rollback and faults cleanly", async () => {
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

    let holdRead = false
    const { promise: readHeld, resolve: noteReadHeld } = Promise.withResolvers<void>()
    const { promise: readGate, reject: failRead } = Promise.withResolvers<void>()
    readGate.catch(() => undefined)

    const disk = wrapDiskWithHooks(rawDisk, {
      onPublishRoot: async (seq, slot, bytes) => {
        if (!holdNextPublish) return rawDisk.publishRoot(seq, slot, bytes)
        holdNextPublish = false
        publishEntered()
        await barrierGate
      },
      onRead: async () => {
        if (!holdRead) return
        holdRead = false
        noteReadHeld()
        await readGate
      },
    })

    const driver = await DiskfsDriver.open(disk, {
      formatIfEmpty: true,
      autoGc: false,
      dataCacheLimit: 1,
    })
    try {
      const seed = new Uint8Array(2 * BLOCK_SIZE).fill(0x10)
      const seedIno = await createFile(driver, driver.rootInode, "seed.bin", seed)
      await driver.sync(0n)
      // Leaves the second block out of the cache.
      await driver.readRange(ROOT_CALLER, seedIno, 0n, new Uint8Array(BLOCK_SIZE))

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
      const hwmOfBarrier = internals(driver).allocator.currentHighWaterMark

      // Mutation #2 rewrites the first block, then suspends reading the second, which it keeps in part.
      holdRead = true
      const op2Promise = driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: seedIno,
        offset: 0n,
        bytes: new Uint8Array(BLOCK_SIZE + 16).fill(0xcc),
        append: false,
      })
      const op2ErrorPromise = op2Promise.then(
        () => undefined,
        (err: unknown) => err,
      )
      await readHeld

      // Barrier #1 fails WHILE op #2 is suspended!
      failBarrier(new VfsErrnoError(Errno.EIO, "injected barrier failure"))
      // Let landBarrier's catch block mark publicationFaulted before op #2 resumes.
      await Promise.resolve()
      await Promise.resolve()

      // Now the read fails -> op #2 rolls back savepoint under publicationFaulted=true,
      // releasing commitChain so syncPromise can complete its fault rollback too.
      failRead(new VfsErrnoError(Errno.EIO, "read failed after barrier fault"))
      expect(await op2ErrorPromise).toBeInstanceOf(VfsErrnoError)
      expect(await syncErrorPromise).toBeInstanceOf(VfsErrnoError)

      // Barrier #1 may have reached the disk, so its blocks stay below the high-water mark.
      expect(internals(driver).allocator.currentHighWaterMark).toBeGreaterThanOrEqual(hwmOfBarrier)
      // Subsequent sync/apply see the fault cleanly without corrupting allocator state.
      await expect(driver.sync(0n)).rejects.toBeInstanceOf(VfsErrnoError)
      await expect(createFile(driver, driver.rootInode, "after-fault.bin")).rejects.toBeInstanceOf(
        VfsErrnoError,
      )
    } finally {
      failRead(new VfsErrnoError(Errno.EIO, "cleanup"))
      await driver.release().catch(() => undefined)
    }
  })

  test("visible publication whose held read succeeds after predecessor barrier fault rejects without exposing overlay or emitting signals", async () => {
    const rawDisk = new FaultingMemoryDisk()
    let holdNextPublish = false
    const publishEntered = Promise.withResolvers<void>()
    const barrierGate = Promise.withResolvers<void>()
    barrierGate.promise.catch(() => undefined)

    let stagesRootPbn: bigint | undefined
    const readHeld = Promise.withResolvers<void>()
    const readGate = Promise.withResolvers<void>()

    const disk = wrapDiskWithHooks(rawDisk, {
      onPublishRoot: async (seq, slot, bytes) => {
        if (!holdNextPublish) return rawDisk.publishRoot(seq, slot, bytes)
        holdNextPublish = false
        publishEntered.resolve()
        await barrierGate.promise
      },
      onRead: async (addr) => {
        if (stagesRootPbn === undefined || packPbn(addr) !== stagesRootPbn) return
        stagesRootPbn = undefined
        readHeld.resolve()
        await readGate.promise
      },
    })

    const driver = await DiskfsDriver.open(disk, {
      formatIfEmpty: true,
      autoGc: false,
      nodeCacheLimit: 1,
      dataCacheLimit: 1,
    })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    const inner = await engine.openRoot("/")
    const root = new PublicRootedHandle(Symbol(), engine, inner, driver, new Map())
    const watchAbort = new AbortController()
    const watchBatches: WatchBatch[] = []
    const watchDone = (async () => {
      for await (const batch of root.watch({ signal: watchAbort.signal })) {
        watchBatches.push(batch)
      }
    })()

    const driverSignals: number[] = []
    const stopDriverChange = engine.onDriverChange((_drv, _mayFree, pressure) => {
      driverSignals.push(pressure ? pressure.unfrozenBlocks : -1)
    })
    const rollbackOrder: string[] = []
    const stopRollback = driver.onRollback(() => {
      rollbackOrder.push("volume-rollback")
    })

    try {
      // Commit a seed file and a finished FileStage so `roots.stages` is persisted on disk.
      const seedStage = await root.stageFile()
      await seedStage.write(encoder.encode("committed-seed"))
      await seedStage.finish()
      await root.replaceFile("seed.txt", seedStage, {
        operation: "seed-op",
        durability: "durable",
      })
      const stage = await root.stageFile()
      await stage.write(encoder.encode("doomed-visible"))
      await stage.finish()
      await driver.sync(0n)

      // Dirty a change and hold its barrier B1 off-chain.
      await root.symlink("seed.txt", "before-barrier")
      holdNextPublish = true
      const syncPromise = driver.sync(0n)
      const syncErr = syncPromise.then(
        () => undefined,
        (err: unknown) => err,
      )
      await publishEntered.promise

      const watchesBefore = watchBatches.length
      const signalsBefore = driverSignals.length

      // Evict caches so `applyStageCommitMutations` reads `roots.stages` from disk inside
      // `withOpRollback` (neither `resolveParentAndLeaf` nor `admitPublication` touches stages).
      stagesRootPbn = internals(driver).roots.stages.pbn
      internals(driver).btree.clearCache()
      internals(driver).dataCache.clear()

      const pubPromise = root.replaceFile("doomed.txt", stage, {
        operation: "doomed-visible-op",
        durability: "visible",
      })
      const pubErr = pubPromise.then(
        () => undefined,
        (err: unknown) => err,
      )
      await readHeld.promise

      // Fail predecessor barrier B1 while P2's read inside `withOpRollback` is suspended.
      barrierGate.reject(new VfsErrnoError(Errno.EIO, "predecessor barrier failed"))
      await Promise.resolve()
      await Promise.resolve()

      // Let the held read SUCCEED (do not fail the read!). `beforeCommit` must reject synchronously
      // before `commitSavepoint()` / `view.endOp(true)`, unwinding the savepoint before fault settlement.
      readGate.resolve()

      expect(await pubErr).toMatchObject({ errno: Errno.EIO })
      expect(await syncErr).toMatchObject({ errno: Errno.EIO })
      expect(driver.isFaulted).toBe(true)
      // Stage stayed unconsumed: retrying replaceFile hits the faulted driver (EIO), not EINVAL.
      await expect(
        root.replaceFile("after-fault.txt", stage, {
          operation: "after-fault-op",
          durability: "visible",
        }),
      ).rejects.toMatchObject({ errno: Errno.EIO })
      expect(rollbackOrder).toEqual(["volume-rollback"])
      // Zero successor watch notification or pressure signal emitted for P2!
      expect(watchBatches.length).toBe(watchesBefore)
      expect(driverSignals.length).toBe(signalsBefore)
      // Live and reopened volumes retain committed state with neither B1 nor P2 exposed.
      expect(decoder.decode((await root.readFile("seed.txt")).bytes)).toBe("committed-seed")
      await expect(root.stat("doomed.txt")).rejects.toMatchObject({ errno: Errno.ENOENT })
      await expect(root.stat("before-barrier")).rejects.toMatchObject({ errno: Errno.ENOENT })

      const reopened = await DiskfsDriver.open(rawDisk.cloneAfterCrash(), { autoGc: false })
      try {
        expect(
          await reopened.lookup(ROOT_CALLER, reopened.rootInode, encoder.encode("seed.txt")),
        ).toBeDefined()
        expect(
          await reopened.lookup(ROOT_CALLER, reopened.rootInode, encoder.encode("doomed.txt")),
        ).toBeUndefined()
        expect(
          await reopened.lookup(ROOT_CALLER, reopened.rootInode, encoder.encode("before-barrier")),
        ).toBeUndefined()
      } finally {
        await reopened.release()
      }
    } finally {
      readGate.resolve()
      barrierGate.resolve()
      watchAbort.abort()
      await watchDone
      stopDriverChange()
      stopRollback()
      await root.close()
      await driver.release().catch(() => undefined)
    }
  })

  test("visible publication rejects when predecessor fault latches between op() returning and runWithOpRollback resuming", async () => {
    // Regression for microtask ordering: op() returns while the volume is still unfaulted
    // (an async check inside fn() would have passed), then an already-queued barrier rejection
    // continuation latches the fault BEFORE runWithOpRollback resumes to call commitSavepoint() /
    // view.endOp(true). `beforeCommit` inside runWithOpRollback must throw synchronously, unwind
    // the savepoint first, then settle the fault without emitting watch or pressure signals.
    const rawDisk = new FaultingMemoryDisk()
    const driver = await DiskfsDriver.open(rawDisk, { formatIfEmpty: true, autoGc: false })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    const inner = await engine.openRoot("/")
    const root = new PublicRootedHandle(Symbol(), engine, inner, driver, new Map())

    try {
      const seedStage = await root.stageFile()
      await seedStage.write(encoder.encode("committed-only"))
      await seedStage.finish()
      await root.replaceFile("seed.txt", seedStage, {
        operation: "seed-microtask",
        durability: "durable",
      })

      const events: string[] = []
      let faulted = false
      let commitSavepointCalled = false
      let endOpPublished: boolean | undefined
      let faultSettled = false
      const barrierReject = Promise.withResolvers<void>()

      // One-hop async barrier rejection (mirrors `disk.publishRoot` -> `landBarrier` catch).
      const landBarrierTask = awaitBarrierOneHop(barrierReject.promise, () => {
        faulted = true
        events.push("barrier-fault-latched")
      })

      const rollbackHost = {
        allocator: {
          beginSavepoint: () => {
            events.push("begin-savepoint")
          },
          commitSavepoint: () => {
            commitSavepointCalled = true
            events.push("commit-savepoint")
          },
          rollbackSavepoint: () => {
            events.push("rollback-savepoint")
          },
        } as unknown as DiskfsAllocator,
        blocks: {
          undo: undefined,
          forget: () => {
            events.push("forget-blocks")
          },
        } as unknown as Parameters<typeof runWithOpRollback>[0]["blocks"],
        pendingBlocks: {
          mutable: () => new Map<bigint, Uint8Array>(),
        } as unknown as Parameters<typeof runWithOpRollback>[0]["pendingBlocks"],
        btree: internals(driver).btree,
        view: {
          beginOp: () => {
            events.push("view-beginOp")
          },
          endOp: (published: boolean) => {
            endOpPublished = published
            events.push(`view-endOp:${published}`)
          },
        } as unknown as Parameters<typeof runWithOpRollback>[0]["view"],
        inodeCache: {
          forgetOpWrites: () => {},
        } as unknown as Parameters<typeof runWithOpRollback>[0]["inodeCache"],
        captureState: () => ({ seq: 1 }),
        restoreState: () => {
          events.push("restore-state")
        },
        syncDiskFault: () => {},
        noteMayFreeChange: () => {},
      }

      const stage = await driver.openFileStage()
      const watchSignals: string[] = []
      const pressureSignals: unknown[] = []

      const fakeCommitHost: DiskfsPublicCommitHost = {
        volumeId: driver.volumeId,
        activeStages: new Map([[stage.stageId, stage]]),
        barrier: () => undefined,
        working: () => ({
          outcome: Promise.resolve({
            kind: "durable",
            volume: driver.volumeId,
            commit: 2n,
            throughMutation: 2n,
          }),
          resolve: () => {},
          reject: () => {},
          retired: Promise.resolve(),
          retire: () => {},
        }),
        dirty: () => true,
        unfrozenBlocks: () => 1,
        commitFailure: () => undefined,
        commitSequence: () => 1n,
        diskFaulted: () => faulted,
        volumeFaulted: () => faulted,
        faultRollbackPending: () => faulted && !faultSettled,
        roomOwed: () => false,
        assertAdmissible: () => {
          if (faulted) throw new VfsErrnoError(Errno.EIO, "faulted")
        },
        assertWritable: () => {
          if (faulted) {
            events.push("beforeCommit-threw")
            throw new VfsErrnoError(Errno.EIO, "predecessor fault latched")
          }
        },
        syncDiskFault: () => {},
        runOperation: (fn) => fn(),
        syncHost: () => {
          throw new Error("unexpected syncHost")
        },
        settleBarrier: async () => {},
        hasPendingReceipt: async () => false,
        admitGrowth: async () => {},
        dropUnreachableBlocks: async () => 0,
        noteDiscardedStage: async () => {},
        withOpRollback: (fn, beforeCommit) =>
          runWithOpRollback(rollbackHost, fn, true, beforeCommit),
        freezeWithRoom: async () => {
          throw new Error("unexpected freeze")
        },
        settleRoom: async () => {},
        settleFault: async () => {
          if (faulted && !faultSettled) {
            faultSettled = true
            events.push("settle-fault")
          }
        },
      }

      const resultPromise = runDiskfsPublicOp(
        fakeCommitHost,
        { durable: false },
        async () => {
          // Queue the 1-hop barrier rejection right before op() returns while still unfaulted:
          // Microtask 1: inner async wrapper rejects; Microtask 2: applyPublicOp's fn() resumes
          // while `faulted` is STILL false and returns; Microtask 3: landBarrierTask latches
          // `faulted = true`; Microtask 4: runWithOpRollback resumes and calls beforeCommit()!
          barrierReject.reject(new VfsErrnoError(Errno.EIO, "late barrier fault"))
          expect(faulted).toBe(false)
          events.push("op-returned-unfaulted")
          return { mutationSeq: 2n }
        },
        stage,
      ).then((published) => {
        watchSignals.push("emitted")
        if (published.writeWatermark) pressureSignals.push(published.writeWatermark)
        return published
      })

      await expect(resultPromise).rejects.toMatchObject({ errno: Errno.EIO })
      await landBarrierTask

      expect(commitSavepointCalled).toBe(false)
      expect(endOpPublished).toBe(false)
      expect(stage.closed).toBe(false)
      expect(watchSignals).toEqual([])
      expect(pressureSignals).toEqual([])
      // Strict ordering proof: op returned unfaulted -> barrier fault latched -> beforeCommit threw
      // -> savepoint rolled back + view.endOp(false) -> volume fault settled!
      expect(events).toEqual([
        "begin-savepoint",
        "view-beginOp",
        "op-returned-unfaulted",
        "barrier-fault-latched",
        "beforeCommit-threw",
        "restore-state",
        "forget-blocks",
        "rollback-savepoint",
        "view-endOp:false",
        "settle-fault",
      ])
      expect(decoder.decode((await root.readFile("seed.txt")).bytes)).toBe("committed-only")
      await driver.abortFileStage(stage)
    } finally {
      await root.close()
      await driver.release().catch(() => undefined)
    }
  })

  test("visible publication rejects EIO without starting op when predecessor fault latches between admission and savepoint entry", async () => {
    const events: string[] = []
    let faulted = false
    let faultSettled = false
    let opStarted = false
    let savepointEntered = false
    let admissionChecks = 0

    const fakeCommitHost: DiskfsPublicCommitHost = {
      volumeId: "diskfs:handoff-fault",
      activeStages: new Map(),
      barrier: () => undefined,
      working: () => ({
        outcome: Promise.resolve({
          kind: "durable",
          volume: "diskfs:handoff-fault",
          commit: 2n,
          throughMutation: 2n,
        }),
        resolve: () => {},
        reject: () => {},
        retired: Promise.resolve(),
        retire: () => {},
      }),
      dirty: () => false,
      unfrozenBlocks: () => 0,
      commitFailure: () => undefined,
      commitSequence: () => 1n,
      diskFaulted: () => faulted,
      volumeFaulted: () => faulted,
      faultRollbackPending: () => faulted && !faultSettled,
      roomOwed: () => false,
      assertAdmissible: () => {},
      assertWritable: () => {
        admissionChecks++
        if (admissionChecks === 1) {
          // Admit cleanly, then latch predecessor fault in the microtask between
          // `await admitPublication(...)` returning and `applyPublicOp` entering `withOpRollback`.
          events.push("admit-writable-ok")
          queueMicrotask(() => {
            faulted = true
            events.push("fault-latched-at-handoff")
          })
          return
        }
        if (faulted) {
          events.push("pre-savepoint-writable-threw")
          throw new VfsErrnoError(Errno.EIO, "predecessor barrier faulted")
        }
      },
      syncDiskFault: () => {},
      runOperation: (fn) => fn(),
      syncHost: () => {
        throw new Error("unexpected syncHost")
      },
      settleBarrier: async () => {},
      hasPendingReceipt: async () => false,
      admitGrowth: async () => {},
      dropUnreachableBlocks: async () => 0,
      noteDiscardedStage: async () => {},
      withOpRollback: async (fn) => {
        savepointEntered = true
        return fn()
      },
      freezeWithRoom: async () => {
        throw new Error("unexpected freeze")
      },
      settleRoom: async () => {},
      settleFault: async () => {
        if (faulted && !faultSettled) {
          faultSettled = true
          events.push("settle-fault")
        }
      },
    }

    await expect(
      runDiskfsPublicOp(fakeCommitHost, { durable: false }, async () => {
        opStarted = true
        throw new VfsErrnoError(Errno.EEXIST, "stale unrolled-back entry")
      }),
    ).rejects.toMatchObject({ errno: Errno.EIO })

    expect(opStarted).toBe(false)
    expect(savepointEntered).toBe(false)
    expect(faultSettled).toBe(true)
    expect(events).toEqual([
      "admit-writable-ok",
      "fault-latched-at-handoff",
      "settle-fault",
      "pre-savepoint-writable-threw",
    ])
  })
})
