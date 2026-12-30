const P1 = 0x9e3779b1 | 0
const P2 = 0x85ebca77 | 0
const P3 = 0xc2b2ae3d | 0
const P4 = 0x27d4eb2f
const P5 = 0x165667b1
const LANES = 4

/** xxHash32 of whole words. Meant for torn, stale and rotten blocks, not for attackers. */
export function checksum(words: Int32Array, from: number, to: number, seed: number): number {
  let i = from
  let h = (seed + P5) | 0
  if (to - from >= LANES) {
    let a = (seed + P1 + P2) | 0
    let b = (seed + P2) | 0
    let c = seed | 0
    let d = (seed - P1) | 0
    for (; i + LANES <= to; i += LANES) {
      a = (a + Math.imul(words[i]!, P2)) | 0
      a = Math.imul((a << 13) | (a >>> 19), P1)
      b = (b + Math.imul(words[i + 1]!, P2)) | 0
      b = Math.imul((b << 13) | (b >>> 19), P1)
      c = (c + Math.imul(words[i + 2]!, P2)) | 0
      c = Math.imul((c << 13) | (c >>> 19), P1)
      d = (d + Math.imul(words[i + 3]!, P2)) | 0
      d = Math.imul((d << 13) | (d >>> 19), P1)
    }
    h =
      (((a << 1) | (a >>> 31)) +
        ((b << 7) | (b >>> 25)) +
        ((c << 12) | (c >>> 20)) +
        ((d << 18) | (d >>> 14))) |
      0
  }
  h = (h + (to - from) * 4) | 0
  for (; i < to; i++) {
    h = (h + Math.imul(words[i]!, P3)) | 0
    h = Math.imul((h << 17) | (h >>> 15), P4)
  }
  h = Math.imul(h ^ (h >>> 15), P2)
  h = Math.imul(h ^ (h >>> 13), P3)
  return h ^ (h >>> 16)
}
