/** CPU time of a browser's Workers, from what Linux counts for each thread. */
import { readdirSync, readFileSync } from "node:fs"

const NS_PER_MS = 1e6
/** What the engines call the thread of a Worker. */
const WORKER_THREADS = ["DOM Worker", "DedicatedWorker", "WebCore: Worker"] as const

/** Threads and processes may end while they are read. */
function text(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}
function names(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}
export const children = (pid: number): number[] =>
  names(`/proc/${pid}/task`).flatMap((thread) => text(`/proc/${pid}/task/${thread}/children`).split(" ").filter(Boolean).map(Number))

function threadTime(task: string): number {
  const name = text(`${task}/comm`)
  if (!WORKER_THREADS.some((worker) => name.startsWith(worker))) return 0
  return Number(text(`${task}/schedstat`).split(" ")[0]) / NS_PER_MS
}
/** Milliseconds of all Workers of the processes `roots` and their children that still run. */
export function workerTime(roots: readonly number[]): number {
  let ms = 0
  for (const pid of roots) {
    for (const thread of names(`/proc/${pid}/task`)) ms += threadTime(`/proc/${pid}/task/${thread}`)
    ms += workerTime(children(pid))
  }
  return ms
}
