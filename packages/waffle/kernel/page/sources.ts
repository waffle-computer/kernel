/** Where a page's Workers come from. */
import type { WorkerSource } from "../../browser/worker/source.ts"

export interface WorkerSources {
  readonly program: WorkerSource
  /** Answers the calls of all programs that run JavaScript in their realm. */
  readonly lanes: WorkerSource
  /** Runs one of those programs. */
  readonly runner: WorkerSource
  readonly disk: WorkerSource
}
/** Those that nobody has given are the package's own files, which the app serves beside its page. */
export const sourcesOf = (given: Partial<WorkerSources> = {}): WorkerSources => ({
  program: given.program ?? "/worker.js",
  lanes: given.lanes ?? "/lane-worker.js",
  runner: given.runner ?? "/runner.js",
  disk: given.disk ?? "/disk-worker.js",
})
