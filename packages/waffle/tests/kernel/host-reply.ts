import { Kernel } from "../../kernel/core.ts"
import type { Scheduler } from "../../kernel/core/host/scheduler.ts"

/** A host action must finish on the selected core. An errno is truthy too. */
export function completed(reply: boolean | void, what: string): void {
  if (reply !== true) throw new Error(`the host did not ${what}`)
}

/** The core that this owner has. A fixture without one fails here: no other core finishes its work. */
export function selectedCore<Core>({ core }: { readonly core?: Core | undefined }): Core {
  if (core) return core
  throw new Error("missing test core")
}

/** A Rust owner without an instance cannot hand an unfinished operation to the comparison core. */
export function comparisonKernel(kernel: Scheduler): Kernel {
  if (kernel instanceof Kernel) return kernel
  throw new Error("missing test core")
}
