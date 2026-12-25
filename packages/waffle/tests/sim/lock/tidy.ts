import { Condemned, type Files, type Kernel, Waiter } from "../../kernel/core.ts"
import type { Context } from "../threads.ts"

export interface Tidies {
  /**
   * It asks first whether this Worker was told to stop, as the kernel's host does, and then leaves everything to the page, also
   * the lock. The kernel does not ask when a change breaks down in what follows it, so `abandon` has to be right by itself too.
   */
  readonly asks?: boolean | undefined
}
/** What is done after a call that broke down. False when that has broken down too, or has said that this Worker has to stop. */
export function tidy(
  kernel: Kernel,
  { plan, wasCutOff }: Pick<Context<Tidies>, "plan" | "wasCutOff">,
  files?: Files,
  /** Called once the core in Rust has tidied up, before the one in TypeScript would put right what is left. */
  afterRust?: () => void,
): boolean {
  try {
    if (plan.asks) kernel.heed()
    if (files) files.waiter = Waiter.NOBODY
    if (kernel.core) {
      kernel.core.abandon()
      afterRust?.()
    }
    kernel.abandon()
    files?.closeKept()
  } catch (error) {
    if (error instanceof Condemned || wasCutOff(error)) return false
    throw error
  }
  return true
}
