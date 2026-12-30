import { Condemned } from "../../../kernel/tables/process.ts"
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"
import { Kernel } from "../../kernel/core.ts"
import type { Context } from "../threads.ts"

export interface Tidies {
  /**
   * It asks first whether this Worker was told to stop, as the kernel's host does, and then leaves everything to the page, also
   * the lock. The kernel does not ask when a change breaks down in what follows it, so `abandon` has to be right by itself too.
   */
  readonly asks?: boolean | undefined
}
/** Closes what a call had open for itself. */
export interface Closes {
  closeKept(): void
}
/** The core undoes what the call has left half done, and gives the lock back. */
function abandon(kernel: WorkerKernel): void {
  if (kernel instanceof Kernel) return kernel.abandon()
  kernel.changes.abandon()
}
/** What is done after a call that broke down. False when that has broken down too, or has said that this Worker has to stop. */
export function tidy(
  kernel: WorkerKernel,
  { plan, wasCutOff }: Pick<Context<Tidies>, "plan" | "wasCutOff">,
  files?: Closes,
  /** Called once the core in Rust has tidied up, before `files` begin a change of their own. */
  afterRust?: () => void,
): boolean {
  try {
    if (plan.asks) kernel.heed()
    abandon(kernel)
    if (kernel.core) afterRust?.()
    files?.closeKept()
  } catch (error) {
    if (error instanceof Condemned || wasCutOff(error)) return false
    throw error
  }
  return true
}
