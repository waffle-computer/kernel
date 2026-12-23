const freeze = Object.freeze

/** `runtime_proc.signal(signal, mode)` modes. */
export const RuntimeSignalMode = freeze({
  DEFAULT: 0,
  IGNORE: 1,
  HANDLE: 2,
  RAISE: 3,
  CHECK_FATAL: 4,
  QUERY: 5,
  CRITICAL_ENTER: 6,
  CRITICAL_EXIT: 7,
  CRITICAL_EXIT_DISPATCH: 8,
  /** Terminates the whole process by `SIGABRT`; reads no handler, mask or disposition. */
  ABORT: 9,
} as const)

/** `SIGCHLD` flag bits accepted in bits 8..9 of `runtime_proc.signal(SIGCHLD, mode)`. */
export const RuntimeSignalFlags = freeze({
  NOCLDSTOP: 0x100,
  NOCLDWAIT: 0x200,
  CHLD_MASK: 0x300,
} as const)

/** Flag bit in `runtime_proc.signal_mask(how, ...)` suppressing synchronous host dispatch. */
export const RuntimeSigmaskFlags = freeze({
  NO_DISPATCH: 0x100,
} as const)

/**
 * Size of the record, which every claim writes whole. It never grows: published programs reserve
 * exactly this much on their stack, so a longer record overwrites what they keep behind it.
 */
export const RAW_SIGINFO_BYTES = 24
export const SIGSET_BYTES = 8

/** Return bitmask of guest-exported `__waffle_signal_dispatch() -> i32`. */
export const DispatchFlags = freeze({
  NONE: 0,
  RAN: 1,
  SA_RESTART: 2,
  /** A cancel can act at the interrupted call: it returns `EINTR` whatever the first handler chose. */
  NO_RESTART: 4,
} as const)

/** Maximum nested host signal dispatch frames before deferring further recursion. */
export const MAX_SIGNAL_NESTING = 64
