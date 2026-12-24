/** The imports behind `more-calls.ts`. They are made only for a program that asks for one of them. */
import { sharedNow } from "../../store/clock.ts"
import { GOES_ON } from "../abi/imports.ts"
import { resultOf as code } from "../abi/results.ts"
import type { Seat, SeldomWaits } from "../abi/placement.ts"
import {
  EBADF,
  EFAULT,
  EINVAL,
  ENOTSUP,
  ERANGE,
  type GuestMemory,
  pickTime,
  SetTime,
  writeByteString,
  writeU64,
} from "../abi/wire.ts"
import {
  type CombinedCalls,
  chmodOpen,
  fchdir,
  pendingSignals,
  renumber,
  setPathTimes,
  truncatePath,
  type Task,
} from "../core.ts"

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
const upSeconds = ({ proc }: CombinedCalls): number =>
  Math.ceil(Math.max(0, sharedNow() - proc.booted) / 1000)
type AnyCall = (...args: never[]) => number
/** The letters of its arguments, `i`, or `I` for i64, and what becomes of it when it had to wait, if it ever does. */
export type MoreImport = readonly [signature: string, call: AnyCall, waits?: SeldomWaits]

/** All of them, so that a program that wants none does not have them made. */
export const MORE: ReadonlySet<string> = new Set([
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

/** Seconds and microseconds, in milliseconds. */
const timeIn = (record: DataView, at: number): number =>
  Number(record.getBigInt64(at, true)) * 1000 + Number(record.getBigInt64(at + 8, true)) / 1000

export function moreImports(
  seat: Seat<Task>,
  guest: GuestMemory,
  calls: CombinedCalls,
): Readonly<Record<string, MoreImport>> {
  const path = (ptr: number, len: number): string => guest.path(ptr, len)

  function setTimes(
    dirfd: number,
    flags: number,
    ptr: number,
    len: number,
    atime: bigint,
    mtime: bigint,
    which: number,
  ): number {
    if (!guest.holds(ptr >>> 0, len >>> 0)) return EFAULT
    const accessed = pickTime(which, SetTime.ATIME, SetTime.ATIME_NOW, atime)
    const modified = pickTime(which, SetTime.MTIME, SetTime.MTIME_NOW, mtime)
    return code(
      setPathTimes(
        calls,
        seat.proc,
        dirfd,
        path(ptr, len),
        (flags & FOLLOW) !== 0,
        accessed,
        modified,
      ),
    )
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
    const asked = guest.take(next >>> 0, ITIMER_BYTES)
    if (!asked || !guest.holds(old >>> 0, ITIMER_BYTES)) return -EFAULT
    const every = timeIn(asked, 0)
    const first = timeIn(asked, 16)
    if (every < 0 || first < 0) return -EINVAL
    if (old) writeTimer(old >>> 0)
    seat.proc.alarmEvery = every
    seat.proc.alarm = first === 0 ? Infinity : performance.now() + first
    return 0
  }

  return {
    "wasi_snapshot_preview1.fd_renumber": [
      "ii",
      (from: number, to: number) => code(renumber(calls, seat.proc, from, to)),
    ],
    "wasi_snapshot_preview1.fd_advise": [
      "iIIi",
      (fd: number, _from: bigint, _length: bigint, advice: number) => {
        if (calls.kernel.file(seat.proc.home, fd) < 0) return EBADF
        return advice > MAX_ADVICE ? EINVAL : 0
      },
    ],
    "wasi_snapshot_preview1.path_filestat_set_times": ["iiiiIIi", setTimes, GOES_ON],
    "wasi_snapshot_preview1.clock_res_get": [
      "ii",
      (_clock: number, out: number) => {
        if (!guest.holds(out >>> 0, 8)) return EFAULT
        writeU64(guest.view, out >>> 0, RESOLUTION_NS)
        return 0
      },
    ],
    "runtime_fs.fchdir": ["i", (fd: number) => code(fchdir(calls, seat.proc, fd)), GOES_ON],
    "runtime_fs.fd_filestat_set_mode": [
      "ii",
      (fd: number, mode: number) => code(chmodOpen(calls, seat.proc, fd, mode)),
      GOES_ON,
    ],
    "runtime_fs.path_truncate": [
      "iiiI",
      (dirfd: number, ptr: number, len: number, size: bigint) => {
        if (!guest.holds(ptr >>> 0, len >>> 0)) return EFAULT
        return size < 0n
          ? EINVAL
          : code(truncatePath(calls, seat.proc, dirfd, path(ptr, len), Number(size)))
      },
      GOES_ON,
    ],
    "runtime_fs.uname_release": [
      "ii",
      (out: number, capacity: number) => {
        if (!guest.holds(out >>> 0, capacity >>> 0)) return EFAULT
        if (capacity >>> 0 <= RELEASE.length) return ERANGE
        writeByteString(`${RELEASE}\0`, guest.bytes, out >>> 0)
        return 0
      },
    ],
    "runtime_fs.sysinfo": [
      "ii",
      (out: number, bytes: number) => {
        if (bytes >>> 0 !== SysInfo.BYTES) return EINVAL
        if (!guest.holds(out >>> 0, bytes)) return EFAULT
        const { view } = guest
        out >>>= 0
        guest.bytes.fill(0, out, out + bytes)
        view.setUint32(out + SysInfo.UPTIME, upSeconds(calls), true)
        view.setUint32(out + SysInfo.TOTAL_RAM, RAM_PAGES, true)
        view.setUint16(out + SysInfo.PROCS, calls.kernel.counts().processes, true)
        view.setUint32(out + SysInfo.MEM_UNIT, RAM_PAGE, true)
        return 0
      },
    ],
    "runtime_proc.itimer_get": ["ii", getTimer],
    "runtime_proc.itimer_set": ["iii", setTimer],
    "runtime_proc.signal_pending": [
      "i",
      (out: number) => {
        if (!guest.holds(out >>> 0, 8)) return -EFAULT
        writeU64(guest.view, out >>> 0, pendingSignals(calls, seat.proc))
        return 0
      },
    ],
  }
}
