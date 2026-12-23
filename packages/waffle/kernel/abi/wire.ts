/** Preview 1 and `runtime_*` numbers, and the few encoders every kernel shares. See docs/host-abi.md. */
import { EFAULT, EINVAL } from "../../core/control/errno.ts"
import { TIME_NOW } from "../../store/time.ts"
export * from "../../core/control/errno.ts"
export { FT_CHAR, FT_DIR, FT_FILE, FT_UNKNOWN } from "../../core/wasi/preview1-flags.ts"

/** Preview 1's file type `symbolic_link`. */
export const FT_SYMLINK = 7

/** `path_open_mode` oflags: Preview 1's four, then the private ones. */
export enum Open {
  CREAT = 1,
  DIRECTORY = 2,
  EXCL = 4,
  TRUNC = 8,
  /** The terminal that is opened does not become the one of the process. */
  NOCTTY = 16,
  WRITE_INTENT = 32,
  CLOEXEC = 64,
  PATH = 128,
}
export enum FdFlag {
  APPEND = 1,
  NONBLOCK = 4,
}
export enum Access {
  READ = 1,
  WRITE = 2,
}
/** What a `PollEntry` may want beside the two of `Access`: that the other side sends no more. */
export const WANT_END = 4
export enum Whence {
  SET = 0,
  CUR = 1,
  END = 2,
}
/** The two rights bits that carry an access mode, in the low word of `rights_base`. */
const RIGHT_READ = 0x2
const RIGHT_WRITE = 0x40
const RIGHT_READDIR = 0x4000
/** `fd_seek` and `fd_tell`. */
const RIGHTS_OF_POSITION = 0x24
const RIGHTS_REST = 0x3fffffff & ~(RIGHT_READ | RIGHT_WRITE | RIGHT_READDIR)

export const accessOfRights = (rights: bigint): number => accessOf(Number(rights & 0xffffffffn))
/** The low half of the rights says it all. */
export function accessOf(low: number): number {
  return (low & RIGHT_READ ? Access.READ : 0) | (low & RIGHT_WRITE ? Access.WRITE : 0)
}
export function rightsOfAccess(access: number, hasPosition = true): number {
  const read = access & Access.READ ? RIGHT_READ | RIGHT_READDIR : 0
  const rest = hasPosition ? RIGHTS_REST : RIGHTS_REST & ~RIGHTS_OF_POSITION
  return rest | read | (access & Access.WRITE ? RIGHT_WRITE : 0)
}

export enum Signal {
  INT = 2,
  ABRT = 6,
  KILL = 9,
  SEGV = 11,
  PIPE = 13,
  ALRM = 14,
  TERM = 15,
  CHLD = 17,
  CONT = 18,
  STOP = 19,
  TTOU = 22,
  URG = 23,
  WINCH = 28,
  MAX = 64,
}
/** `runtime_proc.signal(signal, mode)`. */
export enum SignalMode {
  DEFAULT = 0,
  IGNORE = 1,
  HANDLE = 2,
  RAISE = 3,
  CHECK_FATAL = 4,
  QUERY = 5,
  CRITICAL_ENTER = 6,
  CRITICAL_EXIT = 7,
  CRITICAL_EXIT_DISPATCH = 8,
  ABORT = 9,
  MASK = 0xff,
}
export enum WaitOption {
  NOHANG = 1,
  STOPPED = 2,
  EXITED = 4,
  CONTINUED = 8,
  NOWAIT = 0x01000000,
  WUSAGE = 0x02000000,
}
export enum WaitId {
  ALL = 0,
  PID = 1,
  PGID = 2,
}
export enum ChildCode {
  /** Not from a child, but from a process that called `kill`. */
  SENT = 0,
  EXITED = 1,
  KILLED = 2,
  STOPPED = 5,
  CONTINUED = 6,
}

/** Linux's limit for `readv` and `writev`. A longer list is an error, and so is one of things to poll: the kernel goes through both in one go. */
export const MOST_PIECES = 1024
/** A path with its NUL. */
export const PATH_MAX = 4096
/** Where the size of a shared memory is written, in pages. It changes after the memory itself has grown. */
export interface SharedSize {
  readonly words: Int32Array
  readonly at: number
}
const PAGE = 65536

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
 * `isShared` is false when nobody else can run during a call. Only then may a path stay where it is while it is looked up.
 */
export class Guest {
  memory!: WebAssembly.Memory
  /** Others can change this memory during a call. */
  isShared = false
  private u8 = new Uint8Array(0)
  private dv = new DataView(new ArrayBuffer(0))
  private i32 = new Int32Array(0)
  private size: SharedSize | undefined
  private seen = 0

  /** Growing detaches the buffer of a private memory. The one of a shared memory stays as it is, so `size` tells. */
  bind(memory: WebAssembly.Memory, size?: SharedSize): void {
    this.memory = memory
    this.size = size
    this.isShared = memory.buffer instanceof SharedArrayBuffer
    this.refresh()
  }
  private refresh(): void {
    if (this.size) this.seen = Atomics.load(this.size.words, this.size.at)
    // An engine may not have told this Worker yet that another one has made the memory larger.
    if (this.memory.buffer.byteLength < this.seen * PAGE) this.memory.grow(0)
    this.u8 = new Uint8Array(this.memory.buffer)
    this.dv = new DataView(this.memory.buffer)
    this.i32 = new Int32Array(this.memory.buffer)
  }
  private get stale(): boolean {
    return (
      this.u8.length === 0 ||
      (this.size !== undefined && this.size.words[this.size.at] !== this.seen)
    )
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
  /** Whether `length` bytes at `ptr` are inside the memory. Both are unsigned already. */
  holds(ptr: number, length: number): boolean {
    return ptr + length <= this.bytes.length
  }
  /** A path as a string of our own. The store refuses what fills `PATH_MAX`, so there is no need to read more than that. */
  path(ptr: number, length: number): string {
    return byteString(this.bytes, ptr >>> 0, Math.min(length >>> 0, PATH_MAX))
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
  target: Uint8Array,
  at: number,
  length = text.length,
): void {
  for (let i = 0; i < length; i++) target[at + i] = text.charCodeAt(i)
}

/** Milliseconds, as a float, to the two halves of a u64 nanosecond count. */
export function writeNs(view: DataView, ptr: number, ms: number): void {
  const whole = Math.floor(ms)
  const high = Math.floor(whole / 0x100000)
  const scaledHigh = high * 1e6
  const low = (whole - high * 0x100000) * 1e6 + Math.floor((ms - whole) * 1e6)
  const sum = (scaledHigh % 0x1000) * 0x100000 + low
  view.setUint32(ptr, sum % 0x100000000, true)
  view.setUint32(ptr + 4, Math.floor(scaledHigh / 0x1000) + Math.floor(sum / 0x100000000), true)
}
/** The clocks of Preview 1. */
export enum Clock {
  REALTIME = 0,
  MONOTONIC = 1,
  PROCESS_CPU = 2,
  THREAD_CPU = 3,
}
/** Why there is no answer about `clock` for a program that wants it at `out`, or 0. */
export function clockErrno(guest: Guest, clock: number, out: number): number {
  if (clock >>> 0 > Clock.THREAD_CPU) return EINVAL
  return guest.holds(out >>> 0, 8) ? 0 : EFAULT
}
/** `fd_filestat_set_times` flags. */
export enum SetTime {
  ATIME = 1,
  ATIME_NOW = 2,
  MTIME = 4,
  MTIME_NOW = 8,
}
/** What a program wants for one of a file's times, for `Calls.setTimes`. */
export function pickTime(
  flags: number,
  set: SetTime,
  setNow: SetTime,
  ns: bigint,
): bigint | undefined {
  if ((flags & setNow) !== 0) return TIME_NOW
  return (flags & set) !== 0 ? ns : undefined
}
/** The three times of a `Stat`, as they are. */
export function writeTimes(view: DataView, ptr: number, times: Int32Array): void {
  for (let i = 0; i < times.length; i++) view.setInt32(ptr + i * 4, times[i]!, true)
}
export function msOfNs(ns: bigint): number {
  return Number(ns / 1000n) / 1000
}
export function writeU64(view: DataView, ptr: number, value: number): void {
  view.setUint32(ptr, value % 0x100000000, true)
  view.setUint32(ptr + 4, Math.floor(value / 0x100000000), true)
}
