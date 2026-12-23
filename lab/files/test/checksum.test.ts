import { expect, test } from "bun:test"
import { checksum } from "../src/shared/checksum.ts"

test("the checksum is xxHash32", () => {
  const words = crypto.getRandomValues(new Int32Array(200))
  for (const seed of [0, 1, 12_345, 0x7fff_ffff]) {
    for (let from = 0; from < 3; from++) {
      for (let to = from; to < words.length; to += 1 + (to >> 3)) {
        const bytes = new Uint8Array(words.buffer, from * 4, (to - from) * 4)
        expect(checksum(words, from, to, seed) >>> 0).toBe(Bun.hash.xxHash32(bytes, seed))
      }
    }
  }
})
