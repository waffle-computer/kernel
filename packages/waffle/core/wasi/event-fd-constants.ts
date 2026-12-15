import { objectFreeze } from "../../proc/intrinsics/core.js"
import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../rights.js"

/** Canonical wire flags for `runtime_proc.eventfd(initval, flags)`. */
export const EventfdFlag = objectFreeze({
  CLOEXEC: 1,
  NONBLOCK: 2,
  SEMAPHORE: 4,
} as const)

export const EVENTFD_KNOWN_FLAGS =
  EventfdFlag.CLOEXEC | EventfdFlag.NONBLOCK | EventfdFlag.SEMAPHORE

/** Maximum value an `eventfd` counter may hold (`UINT64_MAX - 1`). */
export const EVENTFD_MAX_COUNT = 0xffff_ffff_ffff_fffen
export const EVENTFD_UINT64_MAX = 0xffff_ffff_ffff_ffffn
export const EVENTFD_VALUE_BYTES = 8

/** Canonical clock IDs for `runtime_proc.timerfd_create(clockid, flags)`. */
export const TimerfdClockId = objectFreeze({
  REALTIME: 0,
  MONOTONIC: 1,
  BOOTTIME: 7,
  REALTIME_ALARM: 8,
  BOOTTIME_ALARM: 9,
} as const)

/** Canonical wire flags for `runtime_proc.timerfd_create(clockid, flags)`. */
export const TimerfdCreateFlag = objectFreeze({
  CLOEXEC: 1,
  NONBLOCK: 2,
} as const)

export const TIMERFD_CREATE_KNOWN_FLAGS = TimerfdCreateFlag.CLOEXEC | TimerfdCreateFlag.NONBLOCK

/** Canonical wire flags for `runtime_proc.timerfd_settime(fd, flags, newPtr, oldPtr)`. */
export const TimerfdSettimeFlag = objectFreeze({
  ABSTIME: 1,
  CANCEL_ON_SET: 2,
} as const)

export const TIMERFD_SETTIME_KNOWN_FLAGS =
  TimerfdSettimeFlag.ABSTIME | TimerfdSettimeFlag.CANCEL_ON_SET

export const TIMERFD_VALUE_BYTES = 8

/** Canonical wire flags for `runtime_proc.signalfd(fd, maskPtr, flags)`. */
export const SignalfdFlag = objectFreeze({
  CLOEXEC: 1,
  NONBLOCK: 2,
} as const)

export const SIGNALFD_KNOWN_FLAGS = SignalfdFlag.CLOEXEC | SignalfdFlag.NONBLOCK

/** Exact 128-byte Linux `struct signalfd_siginfo` field offsets (natural alignment on wasm32/x86_64). */
export const SignalfdSiginfoLayout = objectFreeze({
  SIGNO: 0,
  ERRNO: 4,
  CODE: 8,
  PID: 12,
  UID: 16,
  FD: 20,
  TID: 24,
  BAND: 28,
  OVERRUN: 32,
  TRAPNO: 36,
  STATUS: 40,
  INT: 44,
  PTR: 48,
  UTIME: 56,
  STIME: 64,
  ADDR: 72,
  ADDR_LSB: 80,
  SYSCALL: 84,
  CALL_ADDR: 88,
  ARCH: 96,
  BYTES: 128,
} as const)

/** Maximum records claimed in one `ProcessOwner` `CLAIM_SIGNALFD` turn (64 * 128B = 8 KiB). */
export const SIGNALFD_MAX_CLAIM_BATCH = 64

/** Initial WASI base grant for `eventfd`, `timerfd`, `signalfd` (no `SEEK`/`TELL`). */
export const EVENT_FD_WASI_RIGHTS =
  RIGHT_FD_READ |
  RIGHT_FD_WRITE |
  RIGHT_FD_FILESTAT_GET |
  RIGHT_FD_FDSTAT_SET_FLAGS |
  RIGHT_POLL_FD_READWRITE

/** `/proc/<pid>/fd/N` target labels matching Linux `anon_inode`. */
export const EventFdProcLabel = objectFreeze({
  EVENTFD: "anon_inode:[eventfd]",
  TIMERFD: "anon_inode:[timerfd]",
  SIGNALFD: "anon_inode:[signalfd]",
} as const)
