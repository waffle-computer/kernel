import { Kernel } from "../../kernel/core.ts"
import type { Scheduler } from "../../kernel/core/host/scheduler.ts"

/** A host action must finish on the selected core. An errno is truthy too. */
export function completed(reply: boolean | void, what: string): void {
  if (reply !== true) throw new Error(`the host did not ${what}`)
}

/** A Rust owner without an instance cannot hand an unfinished operation to the comparison core. */
export function comparisonKernel(kernel: Scheduler): Kernel {
  if (kernel instanceof Kernel) return kernel
  throw new Error("missing test core")
}
