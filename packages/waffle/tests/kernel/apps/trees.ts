/** As on the page, a host must complete a request for an app.
 * A missing reply is no answer. */
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { required } from "../../../kernel/core/starting-in-rust.ts"
import { selectedCore } from "../host-reply.ts"

export function endApp(kernel: Scheduler, app: number, signal: number): number {
  const core = selectedCore(kernel)
  return required({ kernel, forNotes: core }, "signal program tree", (rust) =>
    rust.endApp(app, signal),
  )
}

export function appCount(kernel: Scheduler, app: number): number {
  const core = selectedCore(kernel)
  const left = required({ kernel, forNotes: core }, "count program tree", (rust) =>
    rust.appCount(app),
  )
  if (left < 0) throw new Error(`an app cannot have ${left} processes`)
  return left
}
