/**
 * The buffers for what programs have sent ahead of their calls, see `Special.Ahead`. One Worker answers all lanes, so it has all of
 * them, and together they have a limit. One is given back after the call that it was for, or when its program is over.
 */
import { AHEAD_BYTES, WINDOW_BYTES, WRITE_BYTES } from "./layout.ts"

const MOST_BYTES = 4 * AHEAD_BYTES

export class AheadRoom {
  private used = 0
  /** For the next write of any program. A new buffer would cost more than to copy the bytes. What is in it is of an earlier one. */
  private spare: Uint8Array<ArrayBuffer> | undefined

  constructor(private readonly allocate = (bytes: number) => new Uint8Array(bytes)) {}
  /**
   * At least `total` bytes, or nothing when programs have too many already or the engine has no memory. `isWrite`: it can go in
   * pieces as well, so it leaves room for a long request to start a program, which can't.
   */
  take(total: number, isWrite: boolean): Uint8Array<ArrayBuffer> | undefined {
    const bytes = total > WINDOW_BYTES && total < WRITE_BYTES ? WRITE_BYTES : total
    if (this.used + bytes > MOST_BYTES - (isWrite ? AHEAD_BYTES : 0)) return undefined
    const buffer = this.bufferOf(bytes)
    if (buffer) this.used += bytes
    return buffer
  }
  private bufferOf(bytes: number): Uint8Array<ArrayBuffer> | undefined {
    const { spare } = this
    if (spare && bytes === WRITE_BYTES) {
      this.spare = undefined
      return spare
    }
    try {
      return this.allocate(bytes)
    } catch {
      return undefined
    }
  }
  give(buffer: Uint8Array<ArrayBuffer>): void {
    this.used -= buffer.length
    if (buffer.length === WRITE_BYTES) this.spare = buffer
  }
}
