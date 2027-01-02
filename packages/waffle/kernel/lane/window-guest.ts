/**
 * What the kernel's end of a lane sees of its program: the window, and behind it the bytes that the program has sent ahead of its
 * call because they don't fit there, see `Special.Ahead`. They are in a buffer of our own, which the program can't reach any more.
 */
import type { Note } from "../abi/placement.ts"
import { type Gathered, Guest } from "../abi/wire.ts"
import { AheadRoom } from "./ahead-room.ts"
import { AHEAD_BYTES, WINDOW_BYTES } from "./layout.ts"

/** The bytes for one call. Its buffer may have been another program's, so it ends where this one's bytes end. */
class Sent extends Guest {
  private length = 0
  constructor(
    readonly buffer: Uint8Array<ArrayBuffer>,
    private readonly total: number,
  ) {
    super()
    this.bind({ buffer: buffer.buffer } as unknown as WebAssembly.Memory)
  }
  /** They come one after the other, so that there is no gap with bytes of somebody else. */
  add(at: number, bytes: Uint8Array): void {
    const end = at + bytes.length
    if (at !== this.length || end > this.total) throw new RangeError(`${at} to ${end} ahead`)
    this.buffer.set(bytes, at)
    this.length = end
  }
  override upTo(end: number): number {
    return Math.min(end, this.length)
  }
}
const NOTHING = new Sent(new Uint8Array(0), 0)

export class WindowGuest extends Guest implements Note {
  private ahead = NOTHING
  /** What it has of the room, also for calls that wait for a handler. */
  private readonly held = new Set<Sent>()

  constructor(
    window: SharedArrayBuffer,
    private readonly room = new AheadRoom(),
  ) {
    super()
    this.bind({ buffer: window } as unknown as WebAssembly.Memory)
  }
  /**
   * False when there is no room for so many, which the first of them ask for. Whatever a program says here, this only throws, and then
   * the program is over.
   */
  send(at: number, bytes: number, total: number, from: number, isWrite: boolean): boolean {
    if (total >>> 0 > AHEAD_BYTES) throw new RangeError(`${total} bytes ahead`)
    if (at === 0 && !this.begin(total, isWrite)) return false
    this.ahead.add(at, this.bytes.subarray(from, from + (bytes >>> 0)))
    return true
  }
  private begin(total: number, isWrite: boolean): boolean {
    this.forget()
    const buffer = this.room.take(total, isWrite)
    if (!buffer) return false
    this.ahead = new Sent(buffer, total)
    this.held.add(this.ahead)
    return true
  }
  private giveBack(sent: Sent): void {
    if (this.held.delete(sent)) this.room.give(sent.buffer)
  }

  /** The calls of a handler have bytes of their own. */
  putAside(): () => void {
    const { ahead } = this
    this.ahead = NOTHING
    return () => {
      this.forget()
      this.ahead = ahead
    }
  }
  forget(): void {
    this.giveBack(this.ahead)
    this.ahead = NOTHING
  }
  /** The program is over, and so are the calls that wait for its handlers. */
  end(): void {
    for (const sent of this.held) this.giveBack(sent)
    this.ahead = NOTHING
  }

  override part(ptr: number, length: number): Uint8Array<ArrayBufferLike> | undefined {
    if (ptr < WINDOW_BYTES) return super.part(ptr, length)
    return this.ahead.part(ptr - WINDOW_BYTES, length)
  }
  override take(ptr: number, length: number): DataView<ArrayBuffer> | undefined {
    if (ptr < WINDOW_BYTES) return super.take(ptr, length)
    return this.ahead.take(ptr - WINDOW_BYTES, length)
  }
  override pointers(list: number, most: number): readonly number[] | number {
    if (list < WINDOW_BYTES) return super.pointers(list, most)
    return this.ahead.pointers(list - WINDOW_BYTES, most)
  }
  override addString(into: Gathered, ptr: number, limit: number): number {
    if (ptr < WINDOW_BYTES) return super.addString(into, ptr, limit)
    return this.ahead.addString(into, ptr - WINDOW_BYTES, limit)
  }
}
