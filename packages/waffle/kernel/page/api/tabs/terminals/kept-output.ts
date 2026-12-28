/** The last output of a terminal, for a tab that comes later or falls behind. Every byte has a number, from the first one printed. */
const LINE_FEED = 0x0a
const ESCAPE = 0x1b
/** In UTF-8 each byte of a character but the first one is `10xxxxxx`. */
const [FOLLOWS, FOLLOWS_MASK] = [0x80, 0xc0]
/** What a tab has seen that has not seen any byte. */
export const NOTHING_YET = -1

export class KeptOutput {
  private ring: Uint8Array
  /** The oldest byte that is still here. */
  first = 0
  /** How many bytes the terminal has printed. */
  end = 0

  constructor(size: number) {
    this.ring = new Uint8Array(size)
  }
  add(bytes: Uint8Array): void {
    const last = bytes.subarray(-this.ring.length)
    this.end += bytes.length
    this.put(last, this.end - last.length)
    this.first = Math.max(this.first, this.end - this.ring.length)
  }
  /** Keeps at least so much from now on. */
  grow(size: number): void {
    if (size <= this.ring.length) return
    const bytes = this.since(this.first)
    this.ring = new Uint8Array(size)
    this.put(bytes, this.first)
  }
  private put(bytes: Uint8Array, from: number): void {
    const at = from % this.ring.length
    const head = bytes.subarray(0, this.ring.length - at)
    this.ring.set(head, at)
    this.ring.set(bytes.subarray(head.length), 0)
  }
  has(from: number): boolean {
    return from >= this.first
  }
  /** A copy of everything from this byte on. */
  since(from: number, until = this.end): Uint8Array {
    const bytes = new Uint8Array(until - from)
    const at = from % this.ring.length
    const head = this.ring.subarray(at, at + bytes.length)
    bytes.set(head)
    bytes.set(this.ring.subarray(0, bytes.length - head.length), head.length)
    return bytes
  }
  /** The first byte that an empty screen can begin with. After a cut that is never in the middle of a character or a sequence. */
  start(): number {
    if (this.first === 0) return 0
    const kept = this.since(this.first)
    const feed = kept.indexOf(LINE_FEED)
    if (feed >= 0) return this.first + feed + 1
    // A program that only moves the cursor never ends a line.
    const escape = kept.indexOf(ESCAPE)
    return this.first + (escape < 0 ? lastCharacter(kept) : escape)
  }
}
/** Where it starts in UTF-8. What comes next may still belong to it. */
function lastCharacter(bytes: Uint8Array): number {
  let at = bytes.length - 1
  while (at > 0 && (bytes[at]! & FOLLOWS_MASK) === FOLLOWS) at--
  return (bytes[at]! & FOLLOWS_MASK) === FOLLOWS ? bytes.length : at
}
