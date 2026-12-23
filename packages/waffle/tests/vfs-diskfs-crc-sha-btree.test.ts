import { describe, expect, test } from "bun:test"
import { Sha256Hasher } from "../vfs/diskfs/crc32.js"

const encoder = new TextEncoder()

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
