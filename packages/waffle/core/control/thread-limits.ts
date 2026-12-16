/**
 * Secondary threads one process runs at once, the `RLIMIT_NPROC` analog. A spawn past it answers
 * `EAGAIN`, as Linux's `pthread_create` does.
 */
export const MAX_PROCESS_THREADS = 32

/**
 * Linux's default ratio of `threads-max` to `RLIMIT_NPROC`: one process never takes every thread
 * image on the page.
 */
const PAGE_THREADS_PER_PROCESS_LIMIT = 2

/**
 * Secondary thread images the page runs at once, across every process, the `threads-max` analog.
 * An image counts from its launch until its stop witness.
 */
export const MAX_RUNTIME_THREADS = PAGE_THREADS_PER_PROCESS_LIMIT * MAX_PROCESS_THREADS

/**
 * Processors the kernel reports: half the process cap, so a pool of one worker per CPU plus as
 * many named threads fits in one process.
 */
export const MAX_ONLINE_CPUS = MAX_PROCESS_THREADS / PAGE_THREADS_PER_PROCESS_LIMIT

/** Stable capacity for automatic thread pools, independent of current occupancy. */
export function onlineCpuCount(hostCpus = navigator.hardwareConcurrency): number {
  if (!Number.isFinite(hostCpus) || hostCpus < 1) return 1
  return Math.min(Math.trunc(hostCpus), MAX_ONLINE_CPUS)
}
