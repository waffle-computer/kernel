import { checksum } from "../log/checksum.ts"
import { PAGE, PAGE_WORDS } from "../../kernel/tables/store.ts"
import { Damaged } from "./damage.ts"
import { type DiskFile, readAt } from "./disk-file.ts"
import { BIT_WORDS, SEGMENT_BLOCKS, type Space } from "./space.ts"

/**
 * Which blocks are in use, as it stands on disk: a chain of blocks, each with the bits of 127 segments. The two blocks
 * of the root record are always marked. Segments that hold a log are not: a mount finds those in the log itself.
 *
 * block: magic, first segment, number of segments, next block, checksum of the next block, 3 unused | bits
 */
const MAP_MAGIC = 0x2050_414d
const M = { MAGIC: 0, FIRST: 1, COUNT: 2, NEXT: 3, NEXT_SUM: 4, BITS: 8 } as const
const SEGMENTS_EACH = Math.floor((PAGE_WORDS - M.BITS) / BIT_WORDS)

export const mapBlocksFor = (segments: number): number => Math.ceil(segments / SEGMENTS_EACH)

/** The first block of a map, and its checksum. */
export interface MapPlace {
  readonly block: number
  readonly sum: number
}

/** Write the bits of `picture` to these blocks. There are as many as `mapBlocksFor` says. */
export function writeMap(space: Space, picture: Int32Array, blocks: readonly number[]): MapPlace {
  const segments = picture.length / BIT_WORDS
  let next: MapPlace = { block: 0, sum: 0 }
  // Each names the one after it, so the last comes first.
  for (let i = blocks.length - 1; i >= 0; i--) {
    const first = i * SEGMENTS_EACH
    const count = Math.min(SEGMENTS_EACH, segments - first)
    const words = new Int32Array(PAGE_WORDS)
    words.set([MAP_MAGIC, first, count, next.block, next.sum])
    words.set(picture.subarray(first * BIT_WORDS, (first + count) * BIT_WORDS), M.BITS)
    const block = blocks[i]!
    next = { block, sum: checksum(words, 0, PAGE_WORDS, block) }
    space.write(new Uint8Array(words.buffer), block)
  }
  return next
}

/** Mark everything in `space` that the map at this place says. Returns the map's own blocks. */
export function readMap(
  file: DiskFile,
  space: Pick<Space, "markSegment">,
  place: MapPlace,
): number[] {
  const blocks: number[] = []
  for (let next = place; next.block !== 0;) {
    const words = new Int32Array(PAGE_WORDS)
    readAt(file, new Uint8Array(words.buffer), next.block * PAGE)
    if (words[M.MAGIC] !== MAP_MAGIC || checksum(words, 0, PAGE_WORDS, next.block) !== next.sum)
      throw new Damaged(`the map of used blocks, at block ${next.block}`)
    blocks.push(next.block)
    for (let i = 0; i < words[M.COUNT]!; i++)
      space.markSegment(
        words[M.FIRST]! + i,
        words.subarray(M.BITS + i * BIT_WORDS, M.BITS + (i + 1) * BIT_WORDS),
      )
    next = { block: words[M.NEXT]!, sum: words[M.NEXT_SUM]! }
  }
  return blocks
}

const setBit = (picture: Int32Array, block: number): void =>
  void (picture[block >> 5]! |= 1 << (block & 31))
const clearBit = (picture: Int32Array, block: number): void =>
  void (picture[block >> 5]! &= ~(1 << (block & 31)))

/** What will be in use once a new tree is the one that counts. */
export class NextMap {
  private picture: Int32Array
  constructor(space: Space, dead: readonly number[]) {
    this.picture = space.picture()
    for (const block of dead) clearBit(this.picture, block)
  }
  get segments(): number {
    return this.picture.length / BIT_WORDS
  }
  add(block: number): void {
    const segment = Math.floor(block / SEGMENT_BLOCKS)
    if (segment >= this.segments) {
      const larger = new Int32Array((segment + 1) * BIT_WORDS)
      larger.set(this.picture)
      this.picture = larger
    }
    setBit(this.picture, block)
  }
  get bits(): Int32Array {
    return this.picture
  }
}
