/**
 * What the kernel's end of a lane sees of its program: the window, and behind it the bytes that the program has sent ahead of its
 * call because they don't fit there, see `Special.Ahead`. They are in a buffer of our own, which the program can't reach any more.
 */
import type { Note } from "../abi/placement.ts"
import { type Gathered, Guest } from "../abi/wire.ts"
import { AHEAD_BYTES, WINDOW_BYTES } from "./layout.ts"

const NOTHING = new Uint8Array(0)

export class WindowGuest extends Guest implements Note {
  private readonly behind = new Guest()
  private ahead = NOTHING
  /** The ones before. A program that writes as much again needs no new ones, which would cost more than to copy them. */
  private last = NOTHING

  constructor(window: SharedArrayBuffer) {
    super()
    this.bind({ buffer: window } as unknown as WebAssembly.Memory)
    this.keep(NOTHING)
  }
  private keep(ahead: Uint8Array<ArrayBuffer>): void {
    this.ahead = ahead
    this.behind.bind({ buffer: ahead.buffer } as unknown as WebAssembly.Memory)
  }
  /** Whatever a program says here, this only throws, and then the program is over. */
  send(at: number, bytes: number, total: number, from: number): void {
    if (total >>> 0 > AHEAD_BYTES) throw new RangeError(`${total} bytes ahead`)
    if (at === 0) this.keep(this.last.length === total ? this.last : new Uint8Array(total))
    this.ahead.set(this.bytes.subarray(from, from + bytes), at)
  }

  /** The calls of a handler have bytes of their own. */
  putAside(): () => void {
    const { ahead } = this
    this.keep(NOTHING)
    this.last = NOTHING
    return () => this.keep(ahead)
  }
  forget(): void {
    if (this.ahead === NOTHING) return
    this.last = this.ahead
    this.keep(NOTHING)
  }

  override part(ptr: number, length: number): Uint8Array<ArrayBufferLike> | undefined {
    if (ptr < WINDOW_BYTES) return super.part(ptr, length)
    return this.behind.part(ptr - WINDOW_BYTES, length)
  }
  override take(ptr: number, length: number): DataView<ArrayBuffer> | undefined {
    if (ptr < WINDOW_BYTES) return super.take(ptr, length)
    return this.behind.take(ptr - WINDOW_BYTES, length)
  }
  override pointers(list: number, most: number): readonly number[] | number {
    if (list < WINDOW_BYTES) return super.pointers(list, most)
    return this.behind.pointers(list - WINDOW_BYTES, most)
  }
  override addString(into: Gathered, ptr: number, limit: number): number {
    if (ptr < WINDOW_BYTES) return super.addString(into, ptr, limit)
    return this.behind.addString(into, ptr - WINDOW_BYTES, limit)
  }
}
