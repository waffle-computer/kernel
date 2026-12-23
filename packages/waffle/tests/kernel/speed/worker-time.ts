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
/** Milliseconds of all Workers that still run in these processes and in their children. */
export function workerTime(processes: readonly number[]): number {
  let ms = 0
  for (const pid of processes) {
    for (const thread of namesIn(`/proc/${pid}/task`))
      ms += threadTime(`/proc/${pid}/task/${thread}`)
    ms += workerTime(childrenOf(pid))
  }
  return ms
}
const TICK_MS = 10
/** After the name, which may have spaces: state is the first. */
const USER = 11
/** The same for whole processes, with threads that have ended. */
export function processTime(processes: readonly number[]): number {
  let ms = 0
  for (const pid of processes) {
    const fields = textOf(`/proc/${pid}/stat`).split(") ").at(-1)!.split(" ")
    ms += (Number(fields[USER] ?? 0) + Number(fields[USER + 1] ?? 0)) * TICK_MS
    ms += processTime(childrenOf(pid))
  }
  return ms
}
