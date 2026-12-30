/** Bytes at the start of a piece of the log that no other piece has: its checksum, and the numbers of its volume and its group. */
const HEAD_BYTES = 16

/**
 * Blocks that a tab has written, as long as no commit on the disk names them. A piece of the log names what was written before it. The
 * same piece once more, as after the file has ended, names nothing else.
 */
export class Unnamed {
  private readonly blocks = new Set<number>()
  /** What each piece names, by its place and its head. */
  private readonly named = new Map<string, readonly number[]>()
  /** Those that the next flush covers. */
  private pieces: readonly string[] = []

  has(block: number): boolean {
    return this.blocks.has(block)
  }
  wrote(blocks: Iterable<number>): void {
    for (const block of blocks) this.blocks.add(block)
  }
  /** `isThere`: the file has this piece already. When this tab has not written it, it names nothing of what this tab has. */
  logged(piece: Uint8Array, at: number, isThere: boolean): void {
    const key = `${at}: ${piece.subarray(0, HEAD_BYTES).join(" ")}`
    this.pieces = this.pieces.concat(key)
    if (!this.named.has(key)) this.named.set(key, isThere ? [] : Array.from(this.blocks))
  }

  /** A flush has returned. */
  flushed(): void {
    for (const key of this.pieces)
      for (const block of this.named.get(key)!) this.blocks.delete(block)
    this.forgot()
  }
  /** What was on its way to the disk may be gone, so the next flush says nothing of it. */
  forgot(): void {
    this.pieces = []
  }
}
