/** Preview 1 and `runtime_*` numbers, and the few encoders every kernel shares. See docs/host-abi.md. */
import { TIME_NOW } from "../files/src/time.ts"
export * from "../../packages/waffle/core/control/errno.ts"
export {
  FT_CHAR,
  FT_DIR,
  FT_FILE,
  FT_SYMLINK,
  FT_UNKNOWN,
} from "../../packages/waffle/core/wasi/preview1-flags.ts"

/** `path_open_mode` oflags: Preview 1's four, then the private ones. */
export enum Open {
  CREAT = 1,
  DIRECTORY = 2,
  EXCL = 4,
  TRUNC = 8,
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
export enum Whence {
  SET = 0,
  CUR = 1,
  END = 2,
}
/** The two rights bits that carry an access mode, in the low word of `rights_base`. */
const RIGHT_READ = 0x2
const RIGHT_WRITE = 0x40
const RIGHT_READDIR = 0x4000
const RIGHTS_REST = 0x3fffffff & ~(RIGHT_READ | RIGHT_WRITE | RIGHT_READDIR)

export const accessOfRights = (rights: bigint): number => accessOf(Number(rights & 0xffffffffn))
/** The low half of the rights says it all. */
export function accessOf(low: number): number {
  return (low & RIGHT_READ ? Access.READ : 0) | (low & RIGHT_WRITE ? Access.WRITE : 0)
}
export function rightsOfAccess(access: number): number {
  const read = access & Access.READ ? RIGHT_READ | RIGHT_READDIR : 0
  return RIGHTS_REST | read | (access & Access.WRITE ? RIGHT_WRITE : 0)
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
  EXITED = 1,
  KILLED = 2,
}

/** Guest linear memory. Growing detaches the buffer, which shows as a zero-length view. */
export class Guest {
  memory!: WebAssembly.Memory
  private u8 = new Uint8Array(0)
  private dv = new DataView(new ArrayBuffer(0))

  bind(memory: WebAssembly.Memory): void {
    this.memory = memory
    this.refresh()
  }
  private refresh(): void {
    this.u8 = new Uint8Array(this.memory.buffer)
    this.dv = new DataView(this.memory.buffer)
  }
  get bytes(): Uint8Array<ArrayBufferLike> {
    if (this.u8.length === 0) this.refresh()
    return this.u8
  }
  get view(): DataView {
    if (this.u8.length === 0) this.refresh()
    return this.dv
  }
  /** Whether `length` bytes at `ptr` are inside the memory. Both are unsigned already. */
  holds(ptr: number, length: number): boolean {
    return ptr + length <= this.bytes.length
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
    text += String.fromCharCode.apply(null, bytes.subarray(at, Math.min(end, at + 8192)) as unknown as number[])
  return text
}
export function writeByteString(text: string, target: Uint8Array, at: number, length = text.length): void {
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
/** `fd_filestat_set_times` flags. */
export enum SetTime {
  ATIME = 1,
  ATIME_NOW = 2,
  MTIME = 4,
  MTIME_NOW = 8,
}
/** What a program wants for one of a file's times, for `Calls.setTimes`. */
export function pickTime(flags: number, set: SetTime, setNow: SetTime, ns: bigint): bigint | undefined {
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
