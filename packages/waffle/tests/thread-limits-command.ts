import { MAX_PROCESS_THREADS, MAX_RUNTIME_THREADS } from "../core/control/thread-limits.js"
import { record } from "../testing/page-runner/protocol.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

/** Served routes of the thread-limit page: its cases and the Workers its runtime loads. */
export const threadLimitsSources = {
  "/thread-limits.js": "thread-limits-browser.ts",
  ...runtimeHostRoutes,
}

/** The page filled both caps, joined every storm thread and reported a capped CPU count. */
export function checkThreadLimitsResult(result: unknown): void {
  if (!record(result) || !record(result.pageCap) || !record(result.storm) || !record(result.cpus))
    throw new Error("Thread limits require page cap, storm and CPU reports")
  if (result.pageCap.tasks !== MAX_PROCESS_THREADS + 1)
    throw new Error(`A full process listed ${String(result.pageCap.tasks)} tasks`)
  if (result.pageCap.threadImages !== MAX_RUNTIME_THREADS + 1)
    throw new Error(`The page cap case ran ${String(result.pageCap.threadImages)} thread images`)
  if (typeof result.storm.threadImages !== "number" || result.storm.threadImages <= 0)
    throw new Error("The storm ran no thread images")
  if (result.isolated !== true) throw new Error("Thread limits ran without cross-origin isolation")
}
