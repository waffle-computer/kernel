import * as fc from "@shaulavo/standards/dist/fast-check.js"
import { expect, test } from "bun:test"
import {
  decodePathBytes,
  encodePathBytes,
  isCanonicalPath,
  pathByteLength,
  writePathBytes,
} from "../core/path-bytes.js"

/** Every place where the bytes can be cut off. */
function writesEachPrefix(path: string, bytes: Uint8Array): void {
  expect(pathByteLength(path)).toBe(bytes.length)
  for (let capacity = 0; capacity <= bytes.length; capacity++) {
    const prefix = new Uint8Array(capacity)
    expect(writePathBytes(path, prefix)).toBe(capacity)
    expect(prefix).toEqual(bytes.slice(0, capacity))
  }
}

test("path bytes distinguish invalid bytes, valid scalars, BOM and UTF-8 boundary sequences", () => {
  const examples = [
    [[0x80, 0x81, 0xef, 0xbf, 0xbd], "\udc80\udc81\ufffd"],
    [[0xef, 0xbb, 0xbf, 0x2f, 0x7f], "\ufeff/\u007f"],
    [[0xc2, 0x80, 0xdf, 0xbf, 0xe0, 0xa0, 0x80, 0xed, 0x9f, 0xbf], "\u0080\u07ff\u0800\ud7ff"],
    [[0xf0, 0x90, 0x82, 0x80, 0xf4, 0x8f, 0xbf, 0xbf], "\u{10080}\u{10ffff}"],
    [[0xed, 0xa0, 0x80, 0xc0, 0xaf, 0xe0, 0x80], "\udced\udca0\udc80\udcc0\udcaf\udce0\udc80"],
    [[0xf4, 0x90, 0x80, 0x80, 0xf0, 0x80, 0xc2, 0xa2], "\udcf4\udc90\udc80\udc80\udcf0\udc80¢"],
  ] as const
  for (const [values, path] of examples) {
    const bytes = Uint8Array.from(values)
    writesEachPrefix(path, bytes)
    expect(decodePathBytes(bytes)).toBe(path)
    expect(encodePathBytes(path)).toEqual(bytes)
    expect(isCanonicalPath(path)).toBe(true)
  }
})

test("every byte that is no text is written as itself", () => {
  for (let byte = 0x80; byte <= 0xff; byte++)
    writesEachPrefix(String.fromCharCode(0xdc00 + byte), Uint8Array.of(byte))
})

test("bounded writes preserve exactly the prefix of any text, and what is behind it", () => {
  const text = fc.string({ unit: "binary", maxLength: 128, size: "max" })
  fc.assert(
    fc.property(text, fc.integer({ min: 0, max: 512 }), (path, capacity) => {
      const input = new TextEncoder().encode(path)
      expect(pathByteLength(path)).toBe(input.length)
      const output = new Uint8Array(capacity).fill(0xa5)
      const prefix = input.subarray(0, capacity)
      const expected = output.slice()
      expected.set(prefix)
      expect(writePathBytes(path, output)).toBe(prefix.length)
      expect(output).toEqual(expected)
    }),
    { seed: 0xb17e, numRuns: 256 },
  )
})

test("any bytes come back from their name, which is the one spelling they have", () => {
  fc.assert(
    fc.property(fc.uint8Array({ maxLength: 256, size: "max" }), (bytes) => {
      const path = decodePathBytes(bytes)
      expect(isCanonicalPath(path)).toBe(true)
      expect(encodePathBytes(path)).toEqual(bytes)
    }),
    { seed: 0xb17e, numRuns: 256 },
  )
})

test("another spelling of a text, and what no byte can be, are no names", () => {
  const others = [
    "\udcc3\udca9",
    "\udcef\udcbf\udcbd",
    "\udcf0\udc9f\udc99\udc82",
    "\ud800",
    "\udc7f",
  ]
  expect(others.filter(isCanonicalPath)).toEqual([])
})
