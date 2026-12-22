import { describe, expect, test } from "bun:test"
import { CowBTree, type BTreeEntry } from "../vfs/diskfs/btree.js"
import { Sha256Hasher, crc32 } from "../vfs/diskfs/crc32.js"
import { CorruptDiskError, NULL_PBN, type PhysicalRef } from "../vfs/diskfs/format.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { BLOCK_SIZE } from "../vfs/types.js"

const encoder = new TextEncoder()
const NODE_MAGIC = 0x54504257
const NODE_HEADER_BYTES = 24
const NODE_CRC_OFFSET = BLOCK_SIZE - 4
const KIND_LEAF = 1
const KIND_INTERNAL = 2
const REF_ENCODED_BYTES = 20

/** Bit-by-bit reference ISO-HDLC CRC-32 oracle independent of table/slice optimizations. */
function referenceCrc32(bytes: Uint8Array, start = 0, end = bytes.byteLength): number {
  let crc = 0xffffffff
  const limit = Math.min(end, bytes.byteLength)
  for (let i = Math.max(0, start); i < limit; i++) {
    crc ^= bytes[i]!
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function fillPattern(length: number, seed = 17): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = (i * 131 + seed) & 0xff
  }
  return out
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  const out = new Uint8Array(first.byteLength + second.byteLength)
  out.set(first, 0)
  out.set(second, first.byteLength)
  return out
}

async function subtleSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes)
  const digest = await crypto.subtle.digest("SHA-256", copy)
  return toHex(new Uint8Array(digest))
}

function sealPageCrc(page: Uint8Array): number {
  const checksum = crc32(page, 0, NODE_CRC_OFFSET)
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength)
  view.setUint32(NODE_CRC_OFFSET, checksum, true)
  return checksum
}

function makeRawPage(options: {
  readonly magic?: number
  readonly kind: number
  readonly level?: number
  readonly count: number
  readonly incarnation: bigint
  readonly usedEnd: number
  readonly writeBody?: (page: Uint8Array, view: DataView) => void
}): { readonly page: Uint8Array; readonly crc: number } {
  const page = new Uint8Array(BLOCK_SIZE)
  const view = new DataView(page.buffer)
  view.setUint32(0, options.magic ?? NODE_MAGIC, true)
  page[4] = options.kind
  page[5] = options.level ?? 0
  view.setUint16(6, options.count, true)
  view.setBigUint64(8, options.incarnation, true)
  view.setUint32(16, options.usedEnd, true)
  options.writeBody?.(page, view)
  return { page, crc: sealPageCrc(page) }
}

function makeSortedEntries(count: number, keyBytes: number, valueBytes: number): BTreeEntry[] {
  const out: BTreeEntry[] = []
  for (let i = 0; i < count; i++) {
    const key = new Uint8Array(keyBytes)
    key[0] = (i >>> 8) & 0xff
    key[1] = i & 0xff
    for (let k = 2; k < keyBytes; k++) key[k] = (i + k * 7) & 0xff
    const value = new Uint8Array(valueBytes)
    for (let v = 0; v < valueBytes; v++) value[v] = (i * 13 + v) & 0xff
    out.push({ key, value })
  }
  return out
}

function createMemoryBTree(options?: {
  readonly startIncarnation?: bigint
  readonly unalignedReadOffset?: number
  readonly validateKey?: (key: Uint8Array) => void
}): {
  readonly btree: CowBTree
  readonly pages: Map<bigint, Uint8Array>
} {
  const pages = new Map<bigint, Uint8Array>()
  let nextPbn = 1n
  let nextInc = options?.startIncarnation ?? 1n
  const readOffset = options?.unalignedReadOffset ?? 0
  const btree = new CowBTree(
    {
      readNode: async (ref) => {
        const stored = pages.get(ref.pbn)
        if (!stored) throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "missing test page")
        if (readOffset === 0) return stored
        const backing = new Uint8Array(readOffset + stored.byteLength + 7)
        backing.set(stored, readOffset)
        return backing.subarray(readOffset, readOffset + stored.byteLength)
      },
      allocateAndWriteNode: (bytes, incarnation, precomputedCrc) => {
        const pbn = nextPbn++
        const copy = new Uint8Array(bytes)
        pages.set(pbn, copy)
        return { pbn, incarnation, crc: precomputedCrc ?? crc32(copy, 0, NODE_CRC_OFFSET) }
      },
      nextIncarnation: () => nextInc++,
    },
    options?.validateKey ? { validateKey: options.validateKey } : {},
  )
  return { btree, pages }
}

async function expectCorruptDisk(promise: Promise<unknown>, messagePart?: string): Promise<void> {
  try {
    await promise
    throw new Error("Expected CorruptDiskError, but resolved")
  } catch (err) {
    expect(err).toBeInstanceOf(CorruptDiskError)
    const corrupt = err as CorruptDiskError
    expect(corrupt.code).toBe(VfsErrorCode.CorruptDisk)
    if (messagePart !== undefined) {
      expect(corrupt.message).toContain(messagePart)
    }
  }
}

describe("diskfs crc32 slice-by-8", () => {
  test("matches standard ISO-HDLC vectors, empty slices, and every sub-34B length", () => {
    expect(crc32(new Uint8Array(0))).toBe(0x00000000)
    expect(crc32(encoder.encode("123456789"))).toBe(0xcbf43926)
    const sample = fillPattern(40)
    expect(crc32(sample, 10, 10)).toBe(0)
    expect(crc32(sample, 12, 10)).toBe(0)
    for (let len = 0; len <= 33; len++) {
      const slice = sample.subarray(0, len)
      expect(crc32(slice)).toBe(referenceCrc32(slice))
    }
  })

  test("matches bit-for-bit across unaligned offsets (1, 2, 3, 5, 7) and sizes up to 1 MiB", () => {
    const offsets = [0, 1, 2, 3, 5, 7]
    const sizes = [0, 1, 3, 7, 8, 9, 15, 16, 31, 4092, 4096, 65536]
    const maxBuf = fillPattern(65536 + 16, 43)
    for (const off of offsets) {
      for (const sz of sizes) {
        const sub = maxBuf.subarray(off, off + sz)
        const expected = referenceCrc32(sub)
        expect(crc32(sub)).toBe(expected)
        if (sz >= 7) {
          expect(crc32(sub, 3, sz - 2)).toBe(referenceCrc32(sub, 3, sz - 2))
        }
      }
    }
    const oneMiB = fillPattern(1024 * 1024 + 7, 91)
    for (const off of [0, 3, 7]) {
      const slice = oneMiB.subarray(off, off + 1024 * 1024)
      expect(crc32(slice)).toBe(referenceCrc32(slice))
    }
  })

  test("works on SharedArrayBuffer views and streaming/incremental seed updates", () => {
    const sab = new SharedArrayBuffer(4120)
    const view = new Uint8Array(sab)
    view.set(fillPattern(4120, 55))
    for (const off of [0, 1, 3, 5, 7]) {
      const slice = view.subarray(off, off + 4096)
      expect(crc32(slice)).toBe(referenceCrc32(slice))
    }

    const payload = fillPattern(8199, 73)
    const expected = referenceCrc32(payload)
    const chunks = [0, 1, 2, 3, 5, 7, 8, 9, 15, 16, 63, 64, 127, 4092, 4096]
    let running = 0
    let pos = 0
    let stepIdx = 0
    while (pos < payload.byteLength) {
      const step = chunks[stepIdx % chunks.length]!
      const next = Math.min(payload.byteLength, pos + step)
      running = crc32(payload, pos, next, running)
      pos = next
      stepIdx++
    }
    expect(running).toBe(expected)
    expect(crc32(new Uint8Array(0), 0, 0, running)).toBe(expected)
  })
})

describe("diskfs Sha256Hasher", () => {
  test("matches FIPS 180-4 known-answer vectors including 1M 'a' bytes", () => {
    expect(toHex(new Sha256Hasher().digest())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    )
    expect(toHex(new Sha256Hasher().update(encoder.encode("abc")).digest())).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    )
    expect(
      toHex(
        new Sha256Hasher()
          .update(encoder.encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))
          .digest(),
      ),
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1")
    expect(
      toHex(
        new Sha256Hasher()
          .update(
            encoder.encode(
              "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
            ),
          )
          .digest(),
      ),
    ).toBe("cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1")

    const millionA = new Uint8Array(1_000_000).fill(0x61)
    expect(toHex(new Sha256Hasher().update(millionA).digest())).toBe(
      "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
    )
  })

  test("matches Web Crypto across padding boundaries and 1/3/63/64/65-byte split chunks", async () => {
    const boundaryLengths = [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 4096]
    for (const len of boundaryLengths) {
      const data = fillPattern(len, 19)
      const expected = await subtleSha256Hex(data)
      expect(toHex(new Sha256Hasher().update(data).digest())).toBe(expected)
    }

    const payload = fillPattern(520, 31)
    const expected = await subtleSha256Hex(payload)
    for (const chunkSize of [1, 3, 63, 64, 65]) {
      const hasher = new Sha256Hasher()
      hasher.update(new Uint8Array(0))
      for (let off = 0; off < payload.byteLength; off += chunkSize) {
        hasher.update(payload.subarray(off, Math.min(payload.byteLength, off + chunkSize)))
        hasher.update(new Uint8Array(0))
      }
      expect(toHex(hasher.digest())).toBe(expected)
    }
  })

  test("clone() is strictly isolated in both directions and repeated digest() is non-mutating", async () => {
    const prefix58 = fillPattern(58, 7) // bufLen = 58 (>= 56 -> triggers 128-byte 2-block pad)
    const suffixA = fillPattern(133, 29)
    const suffixB = fillPattern(71, 61)

    const orig = new Sha256Hasher().update(prefix58)
    const expectedPrefix = await subtleSha256Hex(prefix58)
    const d1 = orig.digest()
    const d2 = orig.digest()
    expect(toHex(d1)).toBe(expectedPrefix)
    expect(toHex(d2)).toBe(expectedPrefix)
    // Mutating returned digest buffer must not corrupt subsequent digest() calls.
    d1.fill(0)
    expect(toHex(orig.digest())).toBe(expectedPrefix)

    // Clone after digest(), mutate clone first, verify original stays untouched.
    const cloneA = orig.clone()
    cloneA.update(suffixA)
    const expectedCloneA = await subtleSha256Hex(concatBytes(prefix58, suffixA))
    expect(toHex(cloneA.digest())).toBe(expectedCloneA)
    expect(toHex(orig.digest())).toBe(expectedPrefix)

    // Now mutate original across multiple blocks and verify cloneA stays untouched.
    orig.update(suffixB)
    const expectedOrigB = await subtleSha256Hex(concatBytes(prefix58, suffixB))
    expect(toHex(orig.digest())).toBe(expectedOrigB)
    expect(toHex(cloneA.digest())).toBe(expectedCloneA)

    // Interleaved digest() across 2-block pad -> exact 64B boundary -> 1-block pad transitions.
    const stepped = new Sha256Hasher()
    const accumulated: number[] = []
    for (const part of [
      fillPattern(58, 1),
      fillPattern(6, 2),
      fillPattern(12, 3),
      fillPattern(64, 4),
    ]) {
      stepped.update(part)
      for (const byte of part) accumulated.push(byte)
      const expectedStep = await subtleSha256Hex(new Uint8Array(accumulated))
      expect(toHex(stepped.digest())).toBe(expectedStep)
      expect(toHex(stepped.digest())).toBe(expectedStep)
    }
  })
})

describe("diskfs B+tree page encode/decode", () => {
  test("round-trips 0/1/16/64/160 leaf entries, high-bit incarnations, and unaligned page buffers", async () => {
    const highInc = 0xfedc_ba98_7654_3210n
    // 0-entry valid leaf page decodes cleanly as empty.
    {
      const { btree, pages } = createMemoryBTree({ unalignedReadOffset: 3 })
      const empty = makeRawPage({
        kind: KIND_LEAF,
        count: 0,
        incarnation: highInc,
        usedEnd: NODE_HEADER_BYTES,
      })
      pages.set(1n, empty.page)
      const rootRef: PhysicalRef = { pbn: 1n, incarnation: highInc, crc: empty.crc }
      expect(await btree.get(rootRef, encoder.encode("missing"))).toBeUndefined()
      expect(await btree.scanAll(rootRef)).toEqual([])
    }

    // 1, 16, 64, and 160 entries each fit in a single 4 KiB leaf page and round-trip cold.
    for (const count of [1, 16, 64, 160]) {
      const entries = makeSortedEntries(count, 8, 12)
      const { btree, pages } = createMemoryBTree({
        startIncarnation: highInc,
        unalignedReadOffset: 5,
      })
      const root = await btree.bulkLoadSorted(entries)
      expect(pages.size).toBe(1)
      btree.clearCache()
      const decoded = await btree.scanAll(root)
      expect(decoded).toEqual(entries)
      btree.clearCache()
      const mid = entries[Math.floor(count / 2)]!
      expect(await btree.get(root, mid.key)).toEqual(mid.value)
    }
  })

  test("round-trips internal nodes with 1/16/64/160 children", async () => {
    // Single-child internal node (1 child)
    {
      const { btree, pages } = createMemoryBTree()
      const leafEntries = makeSortedEntries(3, 6, 10)
      const leafRef = await btree.bulkLoadSorted(leafEntries)
      const sepKey = leafEntries[0]!.key
      const usedEnd = NODE_HEADER_BYTES + 2 + sepKey.byteLength + REF_ENCODED_BYTES
      const internal = makeRawPage({
        kind: KIND_INTERNAL,
        level: 1,
        count: 1,
        incarnation: 99n,
        usedEnd,
        writeBody: (page, view) => {
          let pos = NODE_HEADER_BYTES
          view.setUint16(pos, sepKey.byteLength, true)
          pos += 2
          page.set(sepKey, pos)
          pos += sepKey.byteLength
          view.setBigUint64(pos, leafRef.pbn, true)
          view.setBigUint64(pos + 8, leafRef.incarnation, true)
          view.setUint32(pos + 16, leafRef.crc, true)
        },
      })
      pages.set(500n, internal.page)
      const intRef: PhysicalRef = { pbn: 500n, incarnation: 99n, crc: internal.crc }
      btree.clearCache()
      expect(await btree.scanAll(intRef)).toEqual(leafEntries)
    }

    // 16, 64, and 160 children in a single level-1 internal root (each leaf holds 1 entry of 3000B).
    for (const childCount of [16, 64, 160]) {
      const entries = makeSortedEntries(childCount, 3, 3000)
      const { btree, pages } = createMemoryBTree({ unalignedReadOffset: 1 })
      const root = await btree.bulkLoadSorted(entries)
      // Expect exact 1 internal root + childCount leaf pages.
      expect(pages.size).toBe(childCount + 1)
      const directChildren = await btree.listDirectChildRefs(root)
      expect(directChildren.length).toBe(childCount)
      btree.clearCache()
      const first = entries[0]!
      const last = entries[childCount - 1]!
      expect(await btree.get(root, first.key)).toEqual(first.value)
      btree.clearCache()
      expect(await btree.get(root, last.key)).toEqual(last.value)
    }
  })

  test("rejects wrong size, corrupt CRC, bad magic, wrong incarnation, out-of-bounds usedEnd, and unknown kind", async () => {
    const { btree, pages } = createMemoryBTree()
    const valid = makeRawPage({
      kind: KIND_LEAF,
      count: 0,
      incarnation: 7n,
      usedEnd: NODE_HEADER_BYTES,
    })

    // Wrong page length
    pages.set(1n, new Uint8Array(BLOCK_SIZE - 1))
    await expectCorruptDisk(
      btree.get({ pbn: 1n, incarnation: 7n, crc: 0 }, new Uint8Array([1])),
      "not 4 KiB",
    )

    // Corrupt CRC (flipped payload byte)
    const badCrc = new Uint8Array(valid.page)
    badCrc[30] = badCrc[30]! ^ 0xff
    pages.set(2n, badCrc)
    await expectCorruptDisk(
      btree.get({ pbn: 2n, incarnation: 7n, crc: valid.crc }, new Uint8Array([1])),
      "CRC mismatch",
    )

    // Bad magic with valid CRC
    const badMagic = makeRawPage({
      magic: 0x11223344,
      kind: KIND_LEAF,
      count: 0,
      incarnation: 7n,
      usedEnd: NODE_HEADER_BYTES,
    })
    pages.set(3n, badMagic.page)
    await expectCorruptDisk(
      btree.get({ pbn: 3n, incarnation: 7n, crc: badMagic.crc }, new Uint8Array([1])),
      "magic",
    )

    // Incarnation mismatch with valid CRC
    pages.set(4n, valid.page)
    await expectCorruptDisk(
      btree.get({ pbn: 4n, incarnation: 8n, crc: valid.crc }, new Uint8Array([1])),
      "incarnation",
    )

    // usedEnd out of bounds (< 24 and > 4092) with valid CRC
    for (const badEnd of [NODE_HEADER_BYTES - 1, NODE_CRC_OFFSET + 1]) {
      const oob = makeRawPage({
        kind: KIND_LEAF,
        count: 0,
        incarnation: 7n,
        usedEnd: badEnd,
      })
      pages.set(5n, oob.page)
      btree.clearCache()
      await expectCorruptDisk(
        btree.get({ pbn: 5n, incarnation: 7n, crc: oob.crc }, new Uint8Array([1])),
        "length out of bounds",
      )
    }

    // Unknown node kind with valid CRC
    for (const badKind of [0, 3, 255]) {
      const unk = makeRawPage({
        kind: badKind,
        count: 0,
        incarnation: 7n,
        usedEnd: NODE_HEADER_BYTES,
      })
      pages.set(6n, unk.page)
      btree.clearCache()
      await expectCorruptDisk(
        btree.get({ pbn: 6n, incarnation: 7n, crc: unk.crc }, new Uint8Array([1])),
        "Unknown B+tree node kind",
      )
    }
  })

  test("rejects truncated entries, invalid internal PBNs, and invalid keys via validateKey", async () => {
    const { btree, pages } = createMemoryBTree({
      validateKey: (key) => {
        if (key.byteLength < 2 || key[0] === 0xff) {
          throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "invalid test key")
        }
      },
    })

    // Truncated leaf header (count = 1, usedEnd = 26 -> needs 28)
    const truncLeafHdr = makeRawPage({
      kind: KIND_LEAF,
      count: 1,
      incarnation: 1n,
      usedEnd: NODE_HEADER_BYTES + 2,
    })
    pages.set(10n, truncLeafHdr.page)
    await expectCorruptDisk(
      btree.get({ pbn: 10n, incarnation: 1n, crc: truncLeafHdr.crc }, new Uint8Array([1, 2])),
      "Truncated leaf header",
    )

    // Truncated leaf entry payload (kLen=10, vLen=10, usedEnd=32 -> needs 48)
    const truncLeafBody = makeRawPage({
      kind: KIND_LEAF,
      count: 1,
      incarnation: 1n,
      usedEnd: NODE_HEADER_BYTES + 8,
      writeBody: (_page, view) => {
        view.setUint16(NODE_HEADER_BYTES, 10, true)
        view.setUint16(NODE_HEADER_BYTES + 2, 10, true)
      },
    })
    pages.set(11n, truncLeafBody.page)
    await expectCorruptDisk(
      btree.get({ pbn: 11n, incarnation: 1n, crc: truncLeafBody.crc }, new Uint8Array([1, 2])),
      "Truncated leaf entry",
    )

    // Truncated internal child header (count = 1, usedEnd = 25 -> needs 26)
    const truncIntHdr = makeRawPage({
      kind: KIND_INTERNAL,
      level: 1,
      count: 1,
      incarnation: 1n,
      usedEnd: NODE_HEADER_BYTES + 1,
    })
    pages.set(12n, truncIntHdr.page)
    await expectCorruptDisk(
      btree.get({ pbn: 12n, incarnation: 1n, crc: truncIntHdr.crc }, new Uint8Array([1, 2])),
      "Truncated internal header",
    )

    // Truncated internal child payload (kLen=4, usedEnd=34 -> needs 24+2+4+20=50)
    const truncIntBody = makeRawPage({
      kind: KIND_INTERNAL,
      level: 1,
      count: 1,
      incarnation: 1n,
      usedEnd: NODE_HEADER_BYTES + 10,
      writeBody: (_page, view) => {
        view.setUint16(NODE_HEADER_BYTES, 4, true)
      },
    })
    pages.set(13n, truncIntBody.page)
    await expectCorruptDisk(
      btree.get({ pbn: 13n, incarnation: 1n, crc: truncIntBody.crc }, new Uint8Array([1, 2])),
      "Truncated internal child",
    )

    // An internal page without children, for a lookup and for a walk over the whole tree
    const childless = makeRawPage({
      kind: KIND_INTERNAL,
      level: 1,
      count: 0,
      incarnation: 1n,
      usedEnd: NODE_HEADER_BYTES,
    })
    pages.set(16n, childless.page)
    const childlessRef = { pbn: 16n, incarnation: 1n, crc: childless.crc }
    await expectCorruptDisk(btree.get(childlessRef, new Uint8Array([1, 2])), "has no children")
    btree.clearCache()
    await expectCorruptDisk(
      btree.visitAllNodes(childlessRef, () => {}),
      "has no children",
    )

    // Invalid internal child PBNs (NULL_PBN and upper 21 bits nonzero)
    for (const badPbn of [NULL_PBN, 1n << 43n]) {
      const badPbnPage = makeRawPage({
        kind: KIND_INTERNAL,
        level: 1,
        count: 1,
        incarnation: 1n,
        usedEnd: NODE_HEADER_BYTES + 2 + 2 + REF_ENCODED_BYTES,
        writeBody: (page, view) => {
          view.setUint16(NODE_HEADER_BYTES, 2, true)
          page[NODE_HEADER_BYTES + 2] = 1
          page[NODE_HEADER_BYTES + 3] = 2
          view.setBigUint64(NODE_HEADER_BYTES + 4, badPbn, true)
          view.setBigUint64(NODE_HEADER_BYTES + 12, 1n, true)
          view.setUint32(NODE_HEADER_BYTES + 20, 0, true)
        },
      })
      pages.set(14n, badPbnPage.page)
      btree.clearCache()
      await expectCorruptDisk(
        btree.get({ pbn: 14n, incarnation: 1n, crc: badPbnPage.crc }, new Uint8Array([1, 2])),
      )
    }

    // Invalid leaf key rejected by validateKey callback
    const badKeyPage = makeRawPage({
      kind: KIND_LEAF,
      count: 1,
      incarnation: 1n,
      usedEnd: NODE_HEADER_BYTES + 4 + 2 + 2,
      writeBody: (page, view) => {
        view.setUint16(NODE_HEADER_BYTES, 2, true)
        view.setUint16(NODE_HEADER_BYTES + 2, 2, true)
        page[NODE_HEADER_BYTES + 4] = 0xff
        page[NODE_HEADER_BYTES + 5] = 0x01
      },
    })
    pages.set(15n, badKeyPage.page)
    await expectCorruptDisk(
      btree.get({ pbn: 15n, incarnation: 1n, crc: badKeyPage.crc }, new Uint8Array([1, 2])),
      "invalid test key",
    )
  })
})
