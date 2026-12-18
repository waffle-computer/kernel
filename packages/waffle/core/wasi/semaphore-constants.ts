/** Constants of the named-semaphore imports (docs/host-abi.md#named-semaphores). */

/** `sizeof(sem_t)`: the shortest file that holds a semaphore. Its first word is the count. */
export const SEM_FILE_BYTES = 16

/** POSIX `SEM_VALUE_MAX`, as musl and Linux have it. */
export const SEM_VALUE_MAX = 0x7fff_ffff

/** Semaphores a process can hold at once: what libc reports as `_SC_SEM_NSEMS_MAX`. */
export const SEM_NSEMS_MAX = 4096

/** The `mode` of `runtime_fs.sem_wait`. */
export const SemWaitMode = Object.freeze({
  /** Return `EAGAIN` instead of waiting. */
  TRY: 0,
  /** Wait without a deadline. */
  WAIT: 1,
  /** Wait until the `CLOCK_REALTIME` deadline. */
  UNTIL: 2,
} as const)
