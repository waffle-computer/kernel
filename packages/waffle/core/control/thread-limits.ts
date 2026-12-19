/**
 * Secondary threads one process runs at once, the `RLIMIT_NPROC` analog. A thread counts until it
 * announces its exit (`runtime_proc.thread_exit`), which libc does before it wakes a joiner, or
 * until it retires when it never announced. A spawn past it answers `EAGAIN` at once, as Linux's
 * `pthread_create` does.
 */
export const MAX_PROCESS_THREADS = 32

/**
 * Linux's default ratio of `threads-max` to `RLIMIT_NPROC`: one process never takes every thread
 * image on the page.
 */
const PAGE_THREADS_PER_PROCESS_LIMIT = 2

/**
 * Secondary thread images the page runs at once, across every process, the `threads-max` analog.
 * An image counts from its launch until its stop witness, since it holds a Worker, a filesystem
 * lane and charged memory until then.
 */
export const MAX_RUNTIME_THREADS = PAGE_THREADS_PER_PROCESS_LIMIT * MAX_PROCESS_THREADS

/**
 * How long a thread launch that found no room, under `MAX_RUNTIME_THREADS` or in the memory
 * ledger, waits for a leaving image to stop before `EAGAIN`. A launch with no image leaving fails
 * at once. The bound holds even when a stop hangs.
 */
export const THREAD_IMAGE_STOP_WAIT_MS = 5_000

/**
 * How long an image whose thread announced its exit counts as leaving before its stop begins. A
 * thread returns within microseconds of its announcement, so its stop normally begins at once; one
 * that keeps running stops counting, and launches stop waiting for it.
 */
export const THREAD_EXIT_STOP_GRACE_MS = 1_000

/**
 * How long a Worker whose thread ended waits for the process's next thread. A program that creates
 * threads in bursts should find it again, and one that is done with them should not keep its memory.
 */
export const IDLE_THREAD_WORKER_MS = 30_000

/**
 * Secondary threads a program sized to the CPU count needs per CPU: one pool worker and one named
 * thread.
 */
const THREADS_PER_ONLINE_CPU = 2

/**
 * Processors the kernel reports, so a pool of one worker per CPU plus as many named threads fits
 * in one process.
 */
export const MAX_ONLINE_CPUS = MAX_PROCESS_THREADS / THREADS_PER_ONLINE_CPU

/** Stable capacity for automatic thread pools, independent of current occupancy. */
export function onlineCpuCount(hostCpus = navigator.hardwareConcurrency): number {
  if (!Number.isFinite(hostCpus) || hostCpus < 1) return 1
  return Math.min(Math.trunc(hostCpus), MAX_ONLINE_CPUS)
}
