/** Preview 1 and `runtime_*` numbers, and the few encoders every kernel shares. See docs/host-abi.md. */
import { EFAULT, EINVAL } from "../../core/control/errno.ts"
import { TIME_NOW } from "../../store/time.ts"
import type { GuestMemory, LentView } from "./guest.ts"
export * from "./guest.ts"
export * from "../../core/control/errno.ts"
export { FT_CHAR, FT_DIR, FT_FILE, FT_UNKNOWN } from "../../core/wasi/preview1-flags.ts"

/** What `uname` and `/proc/sys/kernel/osrelease` say. The calls follow this version of Linux. */
export const KERNEL_RELEASE = "6.18.0-waffle"

/** Preview 1's file types `socket_stream` and `symbolic_link`. */
export const FT_SOCKET = 6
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
  DSYNC = 2,
  NONBLOCK = 4,
  RSYNC = 8,
  SYNC = 16,
}
/** What `fcntl` can change on an open file. */
export const CHANGEABLE_FLAGS = FdFlag.APPEND | FdFlag.NONBLOCK
/** With one of these a write returns when it is on the disk. As on Linux, `O_RSYNC` does the same as `O_SYNC`. */
export const SAVING_FLAGS = FdFlag.DSYNC | FdFlag.RSYNC | FdFlag.SYNC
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
/** `clock_nanosleep` gets a time of the clock, and not how long to sleep. */
export const TIMER_ABSTIME = 1
/** The two rights bits that carry an access mode, in the low word of `rights_base`. */
export const RIGHT_READ = 0x2
export const RIGHT_WRITE = 0x40
export const RIGHT_READDIR = 0x4000
/** `fd_seek` and `fd_tell`. */
export const RIGHTS_OF_POSITION = 0x24
export const RIGHTS_REST = 0x3fffffff & ~(RIGHT_READ | RIGHT_WRITE | RIGHT_READDIR)

export const accessOfRights = (rights: bigint): number => accessOf(Number(rights & 0xffffffffn))
/** The low half of the rights says it all. Go and Zig ask only for `RIGHT_READDIR` when they want to list a directory. */
export function accessOf(low: number): number {
  const read = low & (RIGHT_READ | RIGHT_READDIR) ? Access.READ : 0
  return read | (low & RIGHT_WRITE ? Access.WRITE : 0)
}
export function rightsOfAccess(access: number, hasPosition = true): number {
  const read = access & Access.READ ? RIGHT_READ | RIGHT_READDIR : 0
  const rest = hasPosition ? RIGHTS_REST : RIGHTS_REST & ~RIGHTS_OF_POSITION
  return rest | read | (access & Access.WRITE ? RIGHT_WRITE : 0)
}

export enum Signal {
  HUP = 1,
  INT = 2,
  QUIT = 3,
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
/** What `setrlimit` can limit. These two limits hold, and all others are only remembered. */
export enum Resource {
  PROCESSES = 6,
  DESCRIPTORS = 7,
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

/** Milliseconds, as a float, to the two halves of a u64 nanosecond count. */
export function writeNs(view: LentView, ptr: number, ms: number): void {
  const whole = Math.floor(ms)
  const high = Math.floor(whole / 0x100000)
  const scaledHigh = high * 1e6
  const low = (whole - high * 0x100000) * 1e6 + Math.floor((ms - whole) * 1e6)
  const sum = (scaledHigh % 0x1000) * 0x100000 + low
  view.setUint32(ptr, sum % 0x100000000, true)
  view.setUint32(ptr + 4, Math.floor(scaledHigh / 0x1000) + Math.floor(sum / 0x100000000), true)
}
/** The clocks of Preview 1. A program can sleep by the first two. */
export enum Clock {
  REALTIME = 0,
  MONOTONIC = 1,
  PROCESS_CPU = 2,
  THREAD_CPU = 3,
}
/** Why there is no answer about `clock` for a program that wants it at `out`, or 0. */
export function clockErrno(guest: GuestMemory, clock: number, out: number): number {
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
/** The bits of a mode besides who may read, write and run. */
export enum ModeBit {
  SET_USER = 0o4000,
  /** What is made in a directory with this bit gets the directory's group. */
  SET_GROUP = 0o2000,
  /** In a directory with this bit, only who owns a file or the directory takes the file's name away. */
  STICKY = 0o1000,
}
const EITHER_ATIME = SetTime.ATIME | SetTime.ATIME_NOW
const EITHER_MTIME = SetTime.MTIME | SetTime.MTIME_NOW
/** Whether such flags exist. No time can be a given one and the present one at once. */
export function saysTimes(flags: number): boolean {
  if ((flags & ~(EITHER_ATIME | EITHER_MTIME)) !== 0) return false
  return (flags & EITHER_ATIME) !== EITHER_ATIME && (flags & EITHER_MTIME) !== EITHER_MTIME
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
export function writeTimes(view: LentView, ptr: number, times: Int32Array): void {
  for (let i = 0; i < times.length; i++) view.setInt32(ptr + i * 4, times[i]!, true)
}
const NS_PER_S = 1e9
/** What a `timespec` says, in milliseconds, or nothing when it isn't a time. */
export function msOfTime(time: DataView): number | undefined {
  const seconds = Number(time.getBigInt64(0, true))
  const ns = time.getInt32(8, true)
  return seconds < 0 || ns < 0 || ns >= NS_PER_S ? undefined : seconds * 1000 + ns / 1e6
}
export function msOfNs(ns: bigint): number {
  return Number(ns / 1000n) / 1000
}
export function writeU64(view: LentView, ptr: number, value: number): void {
  view.setUint32(ptr, value % 0x100000000, true)
  view.setUint32(ptr + 4, Math.floor(value / 0x100000000), true)
}
