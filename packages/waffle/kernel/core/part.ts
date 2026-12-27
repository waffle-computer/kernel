/**
 * A part of some memory, for a copy. The last one is kept: programs mostly move the same number of bytes from or to the same place
 * again, and to make a new one takes about as long as to copy a page.
 */
export class Part {
  private at = 0
  private last: Uint8Array
  constructor(private readonly whole: Uint8Array) {
    this.last = whole
  }
  /** The caller has looked that it is inside. */
  of(at: number, bytes: number): Uint8Array {
    if (at === this.at && bytes === this.last.length) return this.last
    this.at = at
    this.last = this.whole.subarray(at, at + bytes)
    return this.last
  }
}
