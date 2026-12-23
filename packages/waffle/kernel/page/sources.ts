/** Where a page's Workers come from, and what it says when one of them doesn't come. */
import type { WorkerSource } from "../../browser/worker/source.ts"

export interface WorkerSources {
  readonly program: WorkerSource
  readonly lanes: WorkerSource
  readonly disk: WorkerSource
}
const SOURCES: WorkerSources = {
  program: "/worker.js",
  lanes: "/lane-worker.js",
  disk: "/disk-worker.js",
}
/** Those that are missing are the usual ones. */
export const sourcesOf = (given: Partial<WorkerSources> | undefined): WorkerSources => ({
  ...SOURCES,
  ...given,
})
/** The browser gives no reason when it can't load a Worker's script. */
export function reasonOf(source: WorkerSource, { message }: Partial<ErrorEvent>): string {
  if (message) return message
  const script = typeof source === "function" ? "its script" : String(source)
  return `cannot load ${script}. The app has to serve it.`
}
