import { describe, expect, test } from "bun:test"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { decodeEntryVersion, encodeEntryVersion } from "../vfs/transport/codec.js"

const LENGTH_BYTES = 2
const UNTOUCHED = 0xaa
const encoder = new TextEncoder()

const TEXTS = [
  "",
  "a",
  "3f2a9c1be8d04476:c:1f",
  "\u0000\u007f",
  "\u0080",
  "é",
  "token-é",
  "日本語",
  "ascii then 😀",
  "\ud800",
  "a\udc80b",
  "x".repeat(300),
  `${"x".repeat(300)}ß`,
]

function buffers(length: number): readonly Uint8Array[] {
  return [
    new Uint8Array(length).fill(UNTOUCHED),
    new Uint8Array(new SharedArrayBuffer(length)).fill(UNTOUCHED),
  ]
}

function version(text: string) {
  return { file: text, entry: "", content: "", metadata: "" }
}

/** The length and UTF-8 bytes the wire carries for each string, encoded in full. */
function wireBytes(texts: readonly string[]): Uint8Array<ArrayBuffer> {
  const parts = texts.map((text) => encoder.encode(text))
  const out = new Uint8Array(parts.reduce((sum, part) => sum + LENGTH_BYTES + part.byteLength, 0))
  const view = new DataView(out.buffer)
  let offset = 0
  for (const part of parts) {
    view.setUint16(offset, part.byteLength, true)
    out.set(part, offset + LENGTH_BYTES)
    offset += LENGTH_BYTES + part.byteLength
  }
  return out
}

function encodeError(text: string, dst: Uint8Array, offset: number): unknown {
  try {
    encodeEntryVersion(version(text), dst, offset)
    return undefined
  } catch (error) {
    return error
  }
}

describe("transport strings", () => {
  for (const text of TEXTS) {
    const label = JSON.stringify(text.length > 20 ? `${text.slice(-4)} (${text.length})` : text)

    test(`${label} is written as its UTF-8 bytes in private and shared memory`, () => {
      const expected = wireBytes([text, "", "", ""])
      for (const dst of buffers(expected.byteLength + 3)) {
        expect(encodeEntryVersion(version(text), dst)).toBe(expected.byteLength)
        expect(new Uint8Array(dst).subarray(0, expected.byteLength)).toEqual(expected)
        expect(Array.from(dst.subarray(expected.byteLength))).toEqual(Array(3).fill(UNTOUCHED))
        const decoded = decodeEntryVersion(new Uint8Array(dst))
        expect(decoded.version).toEqual(version(new TextDecoder().decode(encoder.encode(text))))
      }
    })

    test(`${label} fills the last bytes of a destination of exactly its size`, () => {
      const expected = wireBytes(["", "", "", text])
      for (const dst of buffers(expected.byteLength)) {
        const last = { ...version(""), metadata: text }
        expect(encodeEntryVersion(last, dst)).toBe(expected.byteLength)
        expect(new Uint8Array(dst)).toEqual(expected)
      }
    })

    test(`${label} overflows with ERANGE at every size it does not fit`, () => {
      const offset = 1
      const needed = offset + LENGTH_BYTES + encoder.encode(text).byteLength
      for (let size = offset + LENGTH_BYTES - 1; size < needed; size++) {
        for (const dst of buffers(size)) {
          const error = encodeError(text, dst, offset)
          expect(error).toBeInstanceOf(VfsErrnoError)
          expect((error as VfsErrnoError).errno).toBe(Errno.ERANGE)
          // No length was written for the string that did not fit.
          expect(Array.from(dst.subarray(0, offset + LENGTH_BYTES))).toEqual(
            Array(Math.min(size, offset + LENGTH_BYTES)).fill(UNTOUCHED),
          )
        }
      }
    })
  }
})
