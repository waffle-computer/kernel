export function bitsIn(word: number): number {
  let count = 0
  for (let left = word; left !== 0; left &= left - 1) count++
  return count
}

/** Some of the volume's blocks: a bit for each, and how many there are in each segment. */
export class BlockSet {
  private bits = new Int32Array(0)
  private counts = new Uint16Array(0)
  private readonly words: number
  constructor(private readonly perSegment: number) {
    this.words = perSegment / 32
  }

  /** Have room for the blocks of so many segments. */
  reach(segments: number): void {
    if (segments <= this.counts.length) return
    const room = Math.max(segments, this.counts.length * 2, 16)
    const { bits, counts } = this
    this.bits = new Int32Array(room * this.words)
    this.bits.set(bits)
    this.counts = new Uint16Array(room)
    this.counts.set(counts)
  }
  has(block: number): boolean {
    return (this.bits[block >> 5]! & (1 << (block & 31))) !== 0
  }
  /** False when it is there already. */
  add(block: number): boolean {
    if (this.has(block)) return false
    this.bits[block >> 5]! |= 1 << (block & 31)
    this.counts[Math.floor(block / this.perSegment)]!++
    return true
  }
  /** False when it is not there. */
  delete(block: number): boolean {
    if (!this.has(block)) return false
    this.bits[block >> 5]! &= ~(1 << (block & 31))
    this.counts[Math.floor(block / this.perSegment)]!--
    return true
  }
  /** Those of one segment, a bit for each. */
  addBits(segment: number, bits: Int32Array): void {
    let count = 0
    for (const [i, word] of bits.entries())
      count += bitsIn((this.bits[segment * this.words + i]! |= word))
    this.counts[segment] = count
  }
  /** Those of the first segments that `others` has. */
  addAll(others: BlockSet, segments: number): void {
    const bits = others.picture(segments)
    for (let segment = 0; segment < segments; segment++)
      this.addBits(segment, bits.subarray(segment * this.words, (segment + 1) * this.words))
  }
  /** The bits of the first segments. */
  picture(segments: number): Int32Array {
    return this.bits.slice(0, segments * this.words)
  }
  countIn(segment: number): number {
    return this.counts[segment]!
  }
  /** Those of a segment that `others` does not have. */
  countWithout(others: BlockSet, segment: number): number {
    const first = segment * this.words
    let count = 0
    for (let i = first; i < first + this.words; i++)
      count += bitsIn(this.bits[i]! & ~others.bits[i]!)
    return count
  }
  /** Take those of a segment out that `others` does not have. */
  keepOnly(others: BlockSet, segment: number): void {
    const first = segment * this.words
    this.counts[segment]! -= this.countWithout(others, segment)
    for (let i = first; i < first + this.words; i++) this.bits[i]! &= others.bits[i]!
  }
  isWhole(segment: number): boolean {
    return this.counts[segment] === this.perSegment
  }
  /** Take out all from this segment on. */
  cut(segment = 0): void {
    this.bits.fill(0, segment * this.words)
    this.counts.fill(0, segment)
  }
}
