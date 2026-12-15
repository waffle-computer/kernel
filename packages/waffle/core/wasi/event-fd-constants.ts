const objectFreeze = Object.freeze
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
  EPOLL: "anon_inode:[eventpoll]",
} as const)

/** Canonical wire flags for `runtime_proc.epoll_create1(flags)`. */
export const EpollCreateFlag = objectFreeze({
  CLOEXEC: 1,
} as const)

export const EPOLL_CREATE_KNOWN_FLAGS = EpollCreateFlag.CLOEXEC

/** Canonical `op` values for `runtime_proc.epoll_ctl(epfd, op, fd, eventPtr)`. */
export const EpollCtlOp = objectFreeze({
  ADD: 1,
  DEL: 2,
  MOD: 3,
} as const)

/** Linux `epoll` event flags (exact wire and C `<sys/epoll.h>` bit values). */
export const EpollEventFlag = objectFreeze({
  EPOLLIN: 0x0000_0001,
  EPOLLPRI: 0x0000_0002,
  EPOLLOUT: 0x0000_0004,
  EPOLLERR: 0x0000_0008,
  EPOLLHUP: 0x0000_0010,
  EPOLLRDNORM: 0x0000_0040,
  EPOLLRDBAND: 0x0000_0080,
  EPOLLWRNORM: 0x0000_0100,
  EPOLLWRBAND: 0x0000_0200,
  EPOLLMSG: 0x0000_0400,
  EPOLLRDHUP: 0x0000_2000,
  EPOLLEXCLUSIVE: 0x1000_0000,
  EPOLLWAKEUP: 0x2000_0000,
  EPOLLONESHOT: 0x4000_0000,
  EPOLLET: 0x8000_0000,
} as const)

export const EP_PRIVATE_BITS =
  (EpollEventFlag.EPOLLEXCLUSIVE |
    EpollEventFlag.EPOLLWAKEUP |
    EpollEventFlag.EPOLLONESHOT |
    EpollEventFlag.EPOLLET) >>>
  0

export const EPOLL_EXCLUSIVE_ALLOWED =
  (EpollEventFlag.EPOLLIN |
    EpollEventFlag.EPOLLOUT |
    EpollEventFlag.EPOLLERR |
    EpollEventFlag.EPOLLHUP |
    EpollEventFlag.EPOLLWAKEUP |
    EpollEventFlag.EPOLLET |
    EpollEventFlag.EPOLLEXCLUSIVE) >>>
  0

export const EPOLL_IN_EVENTS =
  EpollEventFlag.EPOLLIN |
  EpollEventFlag.EPOLLRDNORM |
  EpollEventFlag.EPOLLPRI |
  EpollEventFlag.EPOLLRDHUP

export const EPOLL_OUT_EVENTS = EpollEventFlag.EPOLLOUT | EpollEventFlag.EPOLLWRNORM

export const EPOLL_ERR_HUP_EVENTS = EpollEventFlag.EPOLLERR | EpollEventFlag.EPOLLHUP

/** Naturally aligned 16-byte `struct epoll_event` on wasm32 (`u32 events`, 4B pad, `u64 data`). */
export const EPOLL_EVENT_BYTES = 16
export const EPOLL_EVENT_DATA_OFFSET = 8

/** Maximum nesting edge depth (`4` edges = `5` nested epoll instances, matching Linux `EP_MAX_NESTS`). */
export const EPOLL_MAX_NESTS = 4
/** Maximum watched entries per epoll instance (`4,096 * 16 B = 65,536 B === LANE_PAYLOAD_BYTES`). */
export const EPOLL_MAX_ITEMS_PER_INSTANCE = 4_096
/** Global epoll watch cap across one `waffle-fs` kernel. */
export const EPOLL_MAX_TOTAL_WATCHES = 16_384
/** Largest valid `maxevents` accepted by `epoll_pwait` (`INT32_MAX / 16`). */
export const EPOLL_MAX_VALID_EVENTS = Math.floor(0x7fff_ffff / EPOLL_EVENT_BYTES)

/** Flags passed in `VfsOpcode.EPOLL_WAIT_POLL` request `flags` word. */
export const EpollWaitPollFlag = objectFreeze({
  SECONDARY_CALLER: 1,
} as const)
