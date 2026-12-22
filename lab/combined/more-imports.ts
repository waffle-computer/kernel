/** The imports behind `more-calls.ts`. They are made only for a program that asks for one of them. */
import type { Seat } from "../abi/placement.ts"
import { byteString, EBADF, EFAULT, EINVAL, ENOTSUP, ERANGE, type Guest, msOfNs, writeByteString, writeU64 } from "../abi/wire.ts"
import type { CombinedCalls } from "./calls.ts"
import { chmodOpen, fchdir, pendingSignals, pread, pwrite, renumber, setPathTimes, truncatePath } from "./more-calls.ts"
import type { Task } from "./task.ts"

const IOVEC_BYTES = 8
const ITIMER_BYTES = 32
const FOLLOW = 1
const RELEASE = "6.12.0-waffle"
const RESOLUTION_NS = 1_000_000
const MAX_ADVICE = 5
/** Linux's `struct sysinfo` on a 32-bit system. What the kernel does not know stays 0. */
enum SysInfo {
  UPTIME = 0,
  TOTAL_RAM = 16,
  PROCS = 40,
  MEM_UNIT = 52,
  BYTES = 64,
}
/** What a page can have at most with memories of 32 bits, in pages of 4 KiB. */
const RAM_PAGES = 1 << 20
const RAM_PAGE = 4096
/** `setitimer`'s clocks. */
enum Timer {
  REAL = 0,
  VIRTUAL = 1,
  PROF = 2,
}
enum SetTime {
  ATIME = 1,
  ATIME_NOW = 2,
  MTIME = 4,
  MTIME_NOW = 8,
}
type AnyCall = (...args: never[]) => number
/** An import that never waits, and the letters of its arguments: `i`, or `I` for i64. */
export type MoreImport = readonly [signature: string, call: AnyCall]

/** All of them, so that a program that wants none does not have them made. */
export const MORE: ReadonlySet<string> = new Set([
  "wasi_snapshot_preview1.fd_pread",
  "wasi_snapshot_preview1.fd_pwrite",
  "wasi_snapshot_preview1.fd_renumber",
  "wasi_snapshot_preview1.fd_advise",
  "wasi_snapshot_preview1.path_filestat_set_times",
  "wasi_snapshot_preview1.clock_res_get",
  "runtime_fs.fchdir",
  "runtime_fs.fd_filestat_set_mode",
  "runtime_fs.path_truncate",
  "runtime_fs.uname_release",
  "runtime_fs.sysinfo",
  "runtime_proc.itimer_get",
  "runtime_proc.itimer_set",
  "runtime_proc.signal_pending",
])

export function moreImports(seat: Seat<Task>, guest: Guest, calls: CombinedCalls): Readonly<Record<string, MoreImport>> {
  const code = (result: number): number => (result < 0 ? -result : 0)
  const path = (ptr: number, len: number): string => byteString(guest.bytes, ptr >>> 0, len >>> 0)

  /** Move the pieces of `iovs` one after the other, to or from `position` on. */
  function pieces(iovs: number, count: number, position: bigint, out: number, move: (bytes: Uint8Array, at: number) => number): number {
    if (position < 0n) return EINVAL
    if (!guest.holds(out >>> 0, 4)) return EFAULT
    const start = Number(position)
    let moved = 0
    for (let i = 0; i < count; i++) {
      const at = (iovs >>> 0) + i * IOVEC_BYTES
      if (!guest.holds(at, IOVEC_BYTES)) return EFAULT
      const ptr = guest.view.getUint32(at, true)
      const length = guest.view.getUint32(at + 4, true)
      if (!guest.holds(ptr, length)) return EFAULT
      const n = move(guest.bytes.subarray(ptr, ptr + length), start + moved)
      if (n < 0 && moved === 0) return -n
      if (n < 0) break
      moved += n
      if (n < length) break
    }
    guest.view.setUint32(out >>> 0, moved, true)
    return 0
  }
  function setTimes(dirfd: number, flags: number, ptr: number, len: number, atime: bigint, mtime: bigint, which: number): number {
    if (!guest.holds(ptr >>> 0, len >>> 0)) return EFAULT
    const now = performance.timeOrigin + performance.now()
    const pick = (value: bigint, set: number, setNow: number): number => {
      if (which & setNow) return now
      return which & set ? msOfNs(value) : NaN
    }
    const [accessed, changed] = [pick(atime, SetTime.ATIME, SetTime.ATIME_NOW), pick(mtime, SetTime.MTIME, SetTime.MTIME_NOW)]
    return code(setPathTimes(calls, seat.proc, dirfd, path(ptr, len), (flags & FOLLOW) !== 0, accessed, changed))
  }

  // The alarm clock

  function writeTimer(at: number): void {
    const { alarm, alarmEvery } = seat.proc
    const left = alarm === Infinity ? 0 : Math.max(1e-3, alarm - performance.now())
    for (const [i, ms] of [alarmEvery, left].entries()) {
      writeU64(guest.view, at + i * 16, Math.floor(ms / 1000))
      writeU64(guest.view, at + i * 16 + 8, Math.floor((ms % 1000) * 1000))
    }
  }
  function readTime(at: number): number {
    return Number(guest.view.getBigInt64(at, true)) * 1000 + Number(guest.view.getBigInt64(at + 8, true)) / 1000
  }
  function timerErrno(which: Timer): number {
    if (which === Timer.REAL) return 0
    return which === Timer.VIRTUAL || which === Timer.PROF ? -ENOTSUP : -EINVAL
  }
  function getTimer(which: number, out: number): number {
    const errno = timerErrno(which)
    if (errno !== 0) return errno
    if (!guest.holds(out >>> 0, ITIMER_BYTES)) return -EFAULT
    writeTimer(out >>> 0)
    return 0
  }
  function setTimer(which: number, next: number, old: number): number {
    const errno = timerErrno(which)
    if (errno !== 0) return errno
    if (!guest.holds(next >>> 0, ITIMER_BYTES) || !guest.holds(old >>> 0, ITIMER_BYTES)) return -EFAULT
    const every = readTime(next >>> 0)
    const first = readTime((next >>> 0) + 16)
    if (every < 0 || first < 0) return -EINVAL
    if (old) writeTimer(old >>> 0)
    seat.proc.alarmEvery = every
    seat.proc.alarm = first === 0 ? Infinity : performance.now() + first
    return 0
  }

  return {
    "wasi_snapshot_preview1.fd_pread": ["iiiIi", (fd: number, iovs: number, count: number, at: bigint, out: number) =>
      pieces(iovs, count, at, out, (bytes, from) => pread(calls, seat.proc, fd, bytes, from))],
    "wasi_snapshot_preview1.fd_pwrite": ["iiiIi", (fd: number, iovs: number, count: number, at: bigint, out: number) =>
      pieces(iovs, count, at, out, (bytes, to) => pwrite(calls, seat.proc, fd, bytes, to))],
    "wasi_snapshot_preview1.fd_renumber": ["ii", (from: number, to: number) => code(renumber(calls, seat.proc, from, to))],
    "wasi_snapshot_preview1.fd_advise": ["iIIi", (fd: number, _from: bigint, _length: bigint, advice: number) => {
      if (calls.kernel.file(seat.proc.home, fd) < 0) return EBADF
      return advice > MAX_ADVICE ? EINVAL : 0
    }],
    "wasi_snapshot_preview1.path_filestat_set_times": ["iiiiIIi", setTimes],
    "wasi_snapshot_preview1.clock_res_get": ["ii", (_clock: number, out: number) => {
      if (!guest.holds(out >>> 0, 8)) return EFAULT
      writeU64(guest.view, out >>> 0, RESOLUTION_NS)
      return 0
    }],
    "runtime_fs.fchdir": ["i", (fd: number) => code(fchdir(calls, seat.proc, fd))],
    "runtime_fs.fd_filestat_set_mode": ["ii", (fd: number, mode: number) => code(chmodOpen(calls, seat.proc, fd, mode))],
    "runtime_fs.path_truncate": ["iiiI", (dirfd: number, ptr: number, len: number, size: bigint) => {
      if (!guest.holds(ptr >>> 0, len >>> 0)) return EFAULT
      return size < 0n ? EINVAL : code(truncatePath(calls, seat.proc, dirfd, path(ptr, len), Number(size)))
    }],
    "runtime_fs.uname_release": ["ii", (out: number, capacity: number) => {
      if (!guest.holds(out >>> 0, capacity >>> 0)) return EFAULT
      if (capacity >>> 0 <= RELEASE.length) return ERANGE
      writeByteString(`${RELEASE}\0`, guest.bytes, out >>> 0)
      return 0
    }],
    "runtime_fs.sysinfo": ["ii", (out: number, bytes: number) => {
      if (bytes >>> 0 !== SysInfo.BYTES) return EINVAL
      if (!guest.holds(out >>> 0, bytes)) return EFAULT
      const { view } = guest
      out >>>= 0
      guest.bytes.fill(0, out, out + bytes)
      view.setUint32(out + SysInfo.UPTIME, Math.ceil(performance.now() / 1000), true)
      view.setUint32(out + SysInfo.TOTAL_RAM, RAM_PAGES, true)
      view.setUint16(out + SysInfo.PROCS, calls.kernel.counts().processes, true)
      view.setUint32(out + SysInfo.MEM_UNIT, RAM_PAGE, true)
      return 0
    }],
    "runtime_proc.itimer_get": ["ii", getTimer],
    "runtime_proc.itimer_set": ["iii", setTimer],
    "runtime_proc.signal_pending": ["i", (out: number) => {
      if (!guest.holds(out >>> 0, 8)) return -EFAULT
      writeU64(guest.view, out >>> 0, pendingSignals(calls, seat.proc))
      return 0
    }],
  }
}
