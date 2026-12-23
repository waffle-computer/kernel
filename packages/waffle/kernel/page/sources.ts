/** Where a page's Workers come from, and what it says when one of them doesn't come. */
import type { WorkerSource } from "../../browser/worker/source.ts"

export interface WorkerSources {
  readonly program: WorkerSource
  readonly lanes: WorkerSource
  readonly disk: WorkerSource
}
/** Those that nobody has given are the package's own files, which the app serves beside its page. */
export const sourcesOf = (given: Partial<WorkerSources> = {}): WorkerSources => ({
  program: given.program ?? "/worker.js",
  lanes: given.lanes ?? "/lane-worker.js",
  disk: given.disk ?? "/disk-worker.js",
})
/** The browser gives no reason when it can't load a Worker's script. */
export function reasonOf(source: WorkerSource, { message }: Partial<ErrorEvent>): string {
  if (message) return message
  const script = typeof source === "function" ? "its script" : String(source)
  return `cannot load ${script}. The app has to serve it.`
}
