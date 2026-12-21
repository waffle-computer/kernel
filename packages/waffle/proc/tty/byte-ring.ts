export const EMPTY_BYTES = new Uint8Array(0)

const MIN_RING_BACKING_BYTES = 4_096
const BITS_PER_INT32 = 32

function nextPow2(value: number): number {
  if (value <= 1) return 1
  return 1 << (BITS_PER_INT32 - Math.clz32(value - 1))
}

/**
 * Fixed logical-capacity ring buffer for bounded TTY ingress and output queues.
 * Backing allocates lazily on first write (`0 B` while untouched) and grows by powers of two up to
 * `capacity` while linearizing wrapped data cleanly.
 */
export class ByteRing {
  private buf: Uint8Array = EMPTY_BYTES
  private bufLen = 0
  private head = 0
  private len = 0
  constructor(readonly capacity: number) {}
  get size(): number {
    return this.len
  }
  get space(): number {
    return this.capacity - this.len
  }
  get backingByteLength(): number {
    return this.bufLen
  }
  clear(): void {
    this.head = 0
    this.len = 0
    this.buf = EMPTY_BYTES
    this.bufLen = 0
  }
  trimIdle(): void {
    if (this.len !== 0) return
    this.head = 0
    this.buf = EMPTY_BYTES
    this.bufLen = 0
  }
  undoPushes(previousSize: number): void {
    this.len = previousSize
    if (this.len === 0) this.head = 0
  }
  peek(): number {
    return this.buf[this.head]!
  }
  popByte(): number {
    const b = this.buf[this.head]!
    const next = this.head + 1
    this.head = next === this.bufLen ? 0 : next
    this.len--
    return b
  }
  pushByte(b: number): boolean {
    if (this.len >= this.bufLen) return this.pushByteSlow(b)
    let index = this.head + this.len
    if (index >= this.bufLen) index -= this.bufLen
    this.buf[index] = b & 0xff
    this.len++
    return true
  }
  private pushByteSlow(b: number): boolean {
    if (this.len >= this.capacity) return false
    this.ensureBacking(1)
    let index = this.head + this.len
    if (index >= this.bufLen) index -= this.bufLen
    this.buf[index] = b & 0xff
    this.len++
    return true
  }
  pushSlice(src: Uint8Array, offset: number, maxCount: number): number {
    const take = Math.min(maxCount, this.space)
    if (take <= 0) return 0
    if (this.len + take > this.bufLen) this.ensureBacking(take)
    const bufLen = this.bufLen
    const tail = (this.head + this.len) % bufLen
    const first = Math.min(take, bufLen - tail)
    this.buf.set(src.subarray(offset, offset + first), tail)
    const rest = take - first
    if (rest > 0) this.buf.set(src.subarray(offset + first, offset + take), 0)
    this.len += take
    return take
  }
  discard(count: number): void {
    if (count <= 0 || this.len === 0) return
    if (count >= this.len) {
      this.head = 0
      this.len = 0
      return
    }
    this.head = (this.head + count) % this.bufLen
    this.len -= count
  }
  popBytes(maxBytes: number): Uint8Array {
    const take = Math.min(maxBytes, this.len)
    if (take <= 0) return EMPTY_BYTES
    const out = new Uint8Array(take)
    const bufLen = this.bufLen
    const first = Math.min(take, bufLen - this.head)
    out.set(this.buf.subarray(this.head, this.head + first), 0)
    const rest = take - first
    if (rest > 0) out.set(this.buf.subarray(0, rest), first)
    this.discard(take)
    return out
  }
  private ensureBacking(needed: number): void {
    const required = this.len + needed
    const currentLen = this.bufLen
    if (required <= currentLen) return
    const target =
      required >= this.capacity
        ? this.capacity
        : Math.min(this.capacity, Math.max(MIN_RING_BACKING_BYTES, nextPow2(required)))
    const nextBuf = new Uint8Array(target)
    if (this.len > 0) {
      const first = Math.min(this.len, currentLen - this.head)
      nextBuf.set(this.buf.subarray(this.head, this.head + first), 0)
      const rest = this.len - first
      if (rest > 0) nextBuf.set(this.buf.subarray(0, rest), first)
    }
    this.buf = nextBuf
    this.bufLen = target
    this.head = 0
  }
}
