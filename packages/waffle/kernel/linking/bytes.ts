/** Bytes that are written one after the other, and how many they will be shows only at the end. */
const FIRST_ROOM = 1 << 16
const SEVEN_BITS = 0x7f
const MORE = 0x80
const LONGEST_NUMBER = 5

export class Bytes {
  private room = new Uint8Array(FIRST_ROOM)
  private used = 0

  copy(source: Uint8Array, from: number, end: number): void {
    this.need(end - from)
    this.room.set(source.subarray(from, end), this.used)
    this.used += end - from
  }
  add(bytes: ArrayLike<number>): void {
    this.need(bytes.length)
    this.room.set(bytes, this.used)
    this.used += bytes.length
  }
  u32(value: number): void {
    this.need(LONGEST_NUMBER)
    for (; value > SEVEN_BITS; value >>>= 7) this.room[this.used++] = (value & SEVEN_BITS) | MORE
    this.room[this.used++] = value
  }
  /** What was written since the last time. It is valid until the next write. */
  take(): Uint8Array {
    const taken = this.room.subarray(0, this.used)
    this.used = 0
    return taken
  }
  private need(more: number): void {
    const needed = this.used + more
    if (needed <= this.room.length) return
    const larger = new Uint8Array(Math.max(needed, this.room.length * 2))
    larger.set(this.room)
    this.room = larger
  }
}
