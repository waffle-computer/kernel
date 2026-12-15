/** Maximum concurrent secondary threads in one process. */
export const MAX_PROCESS_THREADS = 4

/** Stable capacity for automatic thread pools, independent of current occupancy. */
export function onlineCpuCount(hostCpus = navigator.hardwareConcurrency): number {
  if (!Number.isFinite(hostCpus) || hostCpus < 1) return 1
  return Math.min(Math.trunc(hostCpus), MAX_PROCESS_THREADS)
}
