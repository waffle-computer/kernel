/** The memory of a program: what the kernel's core sees of it, and the narrower side that all other calls get. */
import { E2BIG, EFAULT } from "../../core/control/errno.ts"

/** Linux's limit for `readv` and `writev`. A longer list is an error, and so is one of things to poll: the kernel goes through both in one go. */
export const MOST_PIECES = 1024
/** A path with its NUL. */
export const PATH_MAX = 4096
const PIECE_BYTES = 8
const POINTER_BYTES = 4
/** Where the size of a shared memory is written, in pages. It changes after the memory itself has grown. */
export interface SharedSize {
  readonly words: Int32Array
  readonly at: number
}
/** How many pages a program with a memory of its own counts. The memory may have more, see `worker/prepare.ts`. */
export interface OwnSize {
  readonly value: number
}
const NO_BYTES = new Uint8Array(0)
const PAGE = 65536

/**
 * A part of a program's memory. A call may write there, or lend it to the kernel, which fills it or reads it once. What is
 * there now does not show: an element is `unknown`, so nobody computes with it or hands it on as a number. A comparison
 * compiles all the same, also in a loop that looks for the end of a string. For that there is `addString`.
 */
export interface LentBytes {
  readonly length: number
  [at: number]: unknown
  set(source: ArrayLike<number>, at?: number): void
  fill(value: number, start?: number, end?: number): unknown
  subarray(start: number, end?: number): LentBytes
}
export type LentView = Pick<
  DataView,
  "setBigUint64" | "setInt32" | "setUint16" | "setUint32" | "setUint8"
>
/** Bytes of ours, to which strings of a program are added. It holds nothing between two calls. */
export class Gathered {
  bytes = new Uint8Array(4096)
  length = 0

  empty(): void {
    this.length = 0
  }
  grow(): Uint8Array<ArrayBuffer> {
    const larger = new Uint8Array(this.bytes.length * 2)
    larger.set(this.bytes)
    this.bytes = larger
    return larger
  }
}

/**
 * The memory of a program as a call sees it. It can write there, and what it reads are copies. So what was checked is what
 * is used, whatever another thread of the program does meanwhile, and a second look at the same place stands out.
 *
 * All addresses and lengths are unsigned already, except those of `path`.
 */
export interface GuestMemory {
  /** Others can change this memory during a call. */
  readonly isShared: boolean
  readonly bytes: LentBytes
  readonly view: LentView
  /** Whether `length` bytes at `ptr` are inside the memory. */
  holds(ptr: number, length: number): boolean
  /** Brings `view` and `bytes` to the size that the program has now, for a call that looks itself where they end. */
  follow(): void
  /** The path at `ptr`. One that is not all inside the memory is not read at all, also not the part that is there. */
  path(ptr: number, length: number): string | undefined
  /** A copy of the record at `ptr`. */
  take(ptr: number, length: number): DataView<ArrayBuffer> | undefined
  /** Copies `length` bytes to `at` in `into`, which is ours. False when they are not all inside the memory. */
  copyTo(into: Uint8Array, at: number, ptr: number, length: number): boolean
  /**
   * The address and the length of each piece of a list for `readv` or `writev`, at most `MOST_PIECES`. The next call gets the
   * same array, so nobody may keep it. An empty piece, and a list of none, may have any address, as on Linux. The address of
   * such a piece is 0 here.
   */
  pieces(list: number, count: number): Uint32Array | undefined
  /** The addresses in a list that ends with a null pointer, without that one. Or a negative errno. */
  pointers(list: number, most: number): readonly number[] | number
  /** Adds the string at `ptr` with its NUL to `into`. With it, it has at most `limit` bytes. Answers 0 or a negative errno. */
  addString(into: Gathered, ptr: number, limit: number): number
  /** The only look at a word that is meant to change. One that waits for it looks again. */
  isStill32(at: number, expected: number): boolean
  isStill64(at: number, expected: bigint): boolean
}

const PIECES = new Uint32Array(MOST_PIECES * 2)

/**
 * The memory of a program, whose buffer another one replaces when a private memory grows.
 *
 * It is not ours. Another thread of the program can change it at any moment, and so can the script at the other end of a
 * lane. While a call waits, a signal handler can. So this holds for all code that an import runs:
 *
 * 1. Each word is read once, into a value of our own. That value is checked, and only that value is used. Nothing that was
 *    checked is read again, and nothing that was counted is counted on: a list, a path or a record is copied first.
 * 2. A call that is made again after a wait reads and checks all of it again. What it has kept, such as `seat.progress`,
 *    need not fit what is there now.
 * 3. Nobody gets more of a buffer of ours that programs share than this call has put into it. The number of bytes that were
 *    copied says how much that is, and not the number that was expected.
 * 4. What is written into a program's memory has been seen by it. So what still has to be checked goes into a buffer of
 *    ours first, or it is copied under the lock.
 *
 * It ends where the program says that its memory ends. What is behind that belongs to nobody: an address there is as wrong as
 * one outside, although the memory may go on, because it was made larger ahead or was a larger program's before.
 *
 * Only the kernel's core, and what moves whole memories, use this class. All other code takes a `GuestMemory`.
 *
 * `isShared` is false when nobody else can run during a call. Only then may a path stay where it is while it is looked up.
 */
export class Guest implements GuestMemory {
  memory!: WebAssembly.Memory
  isShared = false
  private u8: Uint8Array<ArrayBufferLike> = NO_BYTES
  private dv = new DataView(NO_BYTES.buffer)
  private i32 = new Int32Array(0)
  private size: SharedSize | undefined
  private counted: OwnSize | undefined
  private seen = 0

  /**
   * Growing detaches the buffer of a private memory. The one of a shared memory stays as it is, so `size` tells. Without a size
   * all of the memory is the program's.
   */
  bind(memory: WebAssembly.Memory, size?: SharedSize, counted?: OwnSize): void {
    this.memory = memory
    this.size = size
    this.counted = counted
    this.isShared = memory.buffer instanceof SharedArrayBuffer
    this.refresh()
  }
  private refresh(): void {
    this.seen = this.size ? Atomics.load(this.size.words, this.size.at) : (this.counted?.value ?? 0)
    // An engine may not have told this Worker yet that another one has made the memory larger.
    if (this.memory.buffer.byteLength < this.seen * PAGE) this.memory.grow(0)
    const { buffer } = this.memory
    const bytes = this.size || this.counted ? this.seen * PAGE : buffer.byteLength
    this.u8 = new Uint8Array(buffer, 0, bytes)
    this.dv = new DataView(buffer, 0, bytes)
    this.i32 = new Int32Array(buffer, 0, bytes / Int32Array.BYTES_PER_ELEMENT)
  }
  private get stale(): boolean {
    return (
      this.u8.length === 0 ||
      (this.size !== undefined && this.size.words[this.size.at] !== this.seen)
    )
  }
  /**
   * Looks how large the program is now. One with a memory of its own does not say when it counts more, so whoever finds an address
   * behind the end asks. When another program or process gets the memory it can count fewer, and then the kernel asks.
   */
  follow(): void {
    if (this.counted && this.counted.value !== this.seen) this.refresh()
  }
  /** How many pages the program has now. */
  pages(): number {
    this.follow()
    return this.bytes.length / PAGE
  }
  /** All that the memory has, also behind the end of the program. For what empties, saves or counts whole memories. */
  get all(): Uint8Array<ArrayBufferLike> {
    if (this.stale) this.refresh()
    return new Uint8Array(this.memory.buffer)
  }
  get bytes(): Uint8Array<ArrayBufferLike> {
    if (this.stale) this.refresh()
    return this.u8
  }
  get view(): DataView {
    if (this.stale) this.refresh()
    return this.dv
  }
  get words(): Int32Array<ArrayBufferLike> {
    if (this.stale) this.refresh()
    return this.i32
  }

  /** `end`, or where the memory ends when that comes first. Ask before `view` or `bytes`: this can replace them. */
  upTo(end: number): number {
    if (end > this.bytes.length) this.follow()
    return Math.min(end, this.bytes.length)
  }
  holds(ptr: number, length: number): boolean {
    return this.upTo(ptr + length) === ptr + length
  }
  /** A path as a string of our own. The store refuses what fills `PATH_MAX`, so there is no need to read more than that. */
  path(ptr: number, length: number): string | undefined {
    if (!this.holds(ptr >>> 0, length >>> 0)) return undefined
    return byteString(this.bytes, ptr >>> 0, Math.min(length >>> 0, PATH_MAX))
  }
  take(ptr: number, length: number): DataView<ArrayBuffer> | undefined {
    if (!this.holds(ptr, length)) return undefined
    const copy = new Uint8Array(length)
    copy.set(this.bytes.subarray(ptr, ptr + length))
    return new DataView(copy.buffer)
  }
  copyTo(into: Uint8Array, at: number, ptr: number, length: number): boolean {
    if (!this.holds(ptr, length)) return false
    into.set(this.bytes.subarray(ptr, ptr + length), at)
    return true
  }
  pieces(list: number, count: number): Uint32Array | undefined {
    if (count > 0 && !this.holds(list, count * PIECE_BYTES)) return undefined
    const { view } = this
    for (let i = 0; i < count; i++) {
      const at = list + i * PIECE_BYTES
      const length = view.getUint32(at + POINTER_BYTES, true)
      PIECES[i * 2] = length > 0 ? view.getUint32(at, true) : 0
      PIECES[i * 2 + 1] = length
    }
    return PIECES
  }
  pointers(list: number, most: number): readonly number[] | number {
    const found: number[] = []
    for (let at = list; this.holds(at, POINTER_BYTES); at += POINTER_BYTES) {
      // Another thread may just have made the memory larger, so a view from before the loop can be too short.
      const pointer = this.view.getUint32(at, true)
      if (pointer === 0) return found
      if (found.push(pointer) > most) return -E2BIG
    }
    return -EFAULT
  }
  addString(into: Gathered, ptr: number, limit: number): number {
    const end = this.upTo(ptr + limit)
    const memory = this.bytes
    let own = into.bytes
    let at = into.length
    for (let from = ptr; from < end; from++) {
      if (at === own.length) own = into.grow()
      const byte = memory[from]!
      own[at++] = byte
      if (byte !== 0) continue
      into.length = at
      return 0
    }
    return end < ptr + limit ? -EFAULT : -E2BIG
  }
  isStill32(at: number, expected: number): boolean {
    return Atomics.load(this.words, at / Int32Array.BYTES_PER_ELEMENT) === expected
  }
  isStill64(at: number, expected: bigint): boolean {
    return Atomics.load(new BigInt64Array(this.words.buffer, at, 1), 0) === expected
  }
}

/**
 * Pathnames are byte strings: one character per byte, 0 to 255. That keeps every POSIX name exact
 * and lets a kernel key a `Map` with it.
 */
export function byteString(bytes: Uint8Array, start: number, length: number): string {
  if (length <= 24) {
    let text = ""
    for (let i = start, end = start + length; i < end; i++) text += String.fromCharCode(bytes[i]!)
    return text
  }
  let text = ""
  for (let at = start, end = start + length; at < end; at += 8192)
    text += String.fromCharCode.apply(
      null,
      bytes.subarray(at, Math.min(end, at + 8192)) as unknown as number[],
    )
  return text
}
export function writeByteString(
  text: string,
  target: LentBytes,
  at: number,
  length = text.length,
): void {
  for (let i = 0; i < length; i++) target[at + i] = text.charCodeAt(i)
}
