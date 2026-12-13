export const EMPTY_BYTES = new Uint8Array(0)

/** Fixed-capacity ring buffer for bounded TTY ingress and output queues. */
export class ByteRing {
  private readonly buf: Uint8Array
  private head = 0
  private len = 0
  constructor(readonly capacity: number) {
    this.buf = new Uint8Array(capacity)
  }
  get size(): number {
    return this.len
  }
  get space(): number {
    return this.capacity - this.len
  }
  clear(): void {
    this.head = 0
    this.len = 0
  }
  undoPushes(previousSize: number): void {
    this.len = previousSize
  }
  peek(): number {
    return this.buf[this.head]!
  }
  popByte(): number {
    const b = this.buf[this.head]!
    this.head = (this.head + 1) % this.capacity
    this.len--
    return b
  }
  pushByte(b: number): boolean {
    if (this.len >= this.capacity) return false
    this.buf[(this.head + this.len) % this.capacity] = b & 0xff
    this.len++
    return true
  }
  pushSlice(src: Uint8Array, offset: number, maxCount: number): number {
    const take = Math.min(maxCount, this.space)
    if (take <= 0) return 0
    const tail = (this.head + this.len) % this.capacity
    const first = Math.min(take, this.capacity - tail)
    this.buf.set(src.subarray(offset, offset + first), tail)
    const rest = take - first
    if (rest > 0) this.buf.set(src.subarray(offset + first, offset + take), 0)
    this.len += take
    return take
  }
  discard(count: number): void {
    this.head = (this.head + count) % this.capacity
    this.len -= count
  }
  popBytes(maxBytes: number): Uint8Array {
    const take = Math.min(maxBytes, this.len)
    if (take <= 0) return EMPTY_BYTES
    const out = new Uint8Array(take)
    const first = Math.min(take, this.capacity - this.head)
    out.set(this.buf.subarray(this.head, this.head + first), 0)
    const rest = take - first
    if (rest > 0) out.set(this.buf.subarray(0, rest), first)
    this.discard(take)
    return out
  }
}
