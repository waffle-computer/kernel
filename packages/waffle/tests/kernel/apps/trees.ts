/** As on the page, a selected Rust host must complete a request for an app.
 * In particular a missing reply cannot turn into a second attempt in TypeScript.
 */
import { appCount as count, endApp as signalTree } from "../../../kernel/core.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { required } from "../../../kernel/core/starting-in-rust.ts"
import { comparisonKernel } from "../host-reply.ts"

export function endApp(kernel: Scheduler, app: number, signal: number): number {
  const { core } = kernel
  if (!core) return signalTree(comparisonKernel(kernel), app, signal)
  return required({ kernel, forNotes: core }, "signal program tree", (rust) =>
    rust.endApp(app, signal),
  )
}

export function appCount(kernel: Scheduler, app: number): number {
  const { core } = kernel
  if (!core) return count(comparisonKernel(kernel), app)
  const left = required({ kernel, forNotes: core }, "count program tree", (rust) =>
    rust.appCount(app),
  )
  if (left < 0) throw new Error(`an app cannot have ${left} processes`)
  return left
}
