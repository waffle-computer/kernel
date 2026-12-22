/** Words per page: its block, and the checksum of what was written there. */
const PAIR = 2
/** Most files are one page. Those need no array of their own. */
const FIRST_ARRAY = 4

/**
 * Where every saved page of every file is on disk, as the last commit left it. Only the disk Worker has this. So it
 * alone decides when a block is free again, and nothing a program does, or fails to finish, can touch that.
 */
export class Places {
  private readonly first: Int32Array
  /** Pages from the second on. */
  private readonly rest = new Map<number, Int32Array>()

  constructor(inodes: number) {
    this.first = new Int32Array(inodes * PAIR)
  }

  /** Set the place of a page. Returns the block it had, or 0. */
  set(ino: number, index: number, block: number, sum: number): number {
    const words = index === 0 ? this.first : this.grown(ino, index)
    const at = index === 0 ? ino * PAIR : (index - 1) * PAIR
    const old = words[at]!
    words[at] = block
    words[at + 1] = sum
    return old
  }

  private grown(ino: number, index: number): Int32Array {
    const words = this.rest.get(ino)
    if (words && index * PAIR <= words.length) return words
    const larger = new Int32Array(Math.max(FIRST_ARRAY, index, words ? words.length : 0) * PAIR)
    if (words) larger.set(words)
    this.rest.set(ino, larger)
    return larger
  }

  block(ino: number, index: number): number {
    return index === 0 ? this.first[ino * PAIR]! : (this.rest.get(ino)?.[(index - 1) * PAIR] ?? 0)
  }
  sum(ino: number, index: number): number {
    return index === 0 ? this.first[ino * PAIR + 1]! : (this.rest.get(ino)?.[(index - 1) * PAIR + 1] ?? 0)
  }

  /** Forget the pages from `keep` on, and hand their blocks to `free`. */
  cut(ino: number, keep: number, free: (block: number) => void): void {
    if (keep === 0 && this.first[ino * PAIR] !== 0) {
      free(this.first[ino * PAIR]!)
      this.first[ino * PAIR] = 0
    }
    const words = this.rest.get(ino)
    if (!words) return
    for (let at = Math.max(0, keep - 1) * PAIR; at < words.length; at += PAIR) {
      if (words[at] === 0) continue
      free(words[at]!)
      words[at] = 0
    }
    if (keep <= 1) this.rest.delete(ino)
  }

  /** Every page of a file that has a place, in order. */
  each(ino: number, use: (index: number, block: number, sum: number) => void): void {
    if (this.first[ino * PAIR] !== 0) use(0, this.first[ino * PAIR]!, this.first[ino * PAIR + 1]!)
    const words = this.rest.get(ino)
    if (!words) return
    for (let at = 0; at < words.length; at += PAIR) if (words[at] !== 0) use(at / PAIR + 1, words[at]!, words[at + 1]!)
  }

  /** Bytes this takes, for the report. */
  get bytes(): number {
    let sum = this.first.byteLength
    for (const words of this.rest.values()) sum += words.byteLength
    return sum
  }
}
