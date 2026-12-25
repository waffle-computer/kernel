/** The CPU time of a browser's Workers, from what Linux counts for each thread. */
import { readdirSync, readFileSync } from "node:fs"

const NS_PER_MS = 1e6
/** What the engines call the thread of a Worker. */
const WORKER_THREADS = ["DOM Worker", "DedicatedWorker", "WebCore: Worker"] as const

/** Threads and processes may end while they are read. */
function textOf(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}
function namesIn(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}
export const childrenOf = (pid: number): number[] =>
  namesIn(`/proc/${pid}/task`).flatMap((thread) =>
    textOf(`/proc/${pid}/task/${thread}/children`).split(" ").filter(Boolean).map(Number),
  )

function threadTime(thread: string): number {
  const name = textOf(`${thread}/comm`)
  if (!WORKER_THREADS.some((worker) => name.startsWith(worker))) return 0
  return Number(textOf(`${thread}/schedstat`).split(" ")[0]) / NS_PER_MS
}
/** Milliseconds of each Worker that runs, by its thread. */
export type WorkerTimes = ReadonlyMap<string, number>
/** Those in these processes and in their children. */
export function workerTimes(
  processes: readonly number[],
  times: Map<string, number> = new Map(),
): WorkerTimes {
  for (const pid of processes) {
    for (const thread of namesIn(`/proc/${pid}/task`)) {
      const path = `/proc/${pid}/task/${thread}`
      times.set(path, threadTime(path))
    }
    workerTimes(childrenOf(pid), times)
  }
  return times
}
/**
 * What the Workers that still run have used since `before`. Those of the last page may end meanwhile, and then they have no
 * time any more, also when they end while they are read.
 */
export function usedSince(before: WorkerTimes, now: WorkerTimes): number {
  let ms = 0
  for (const [thread, time] of now) ms += Math.max(0, time - (before.get(thread) ?? 0))
  return ms
}
