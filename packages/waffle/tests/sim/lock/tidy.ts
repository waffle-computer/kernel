import { Condemned, type Files, type Kernel, Waiter } from "../../kernel/core.ts"
import type { Context } from "../threads.ts"

/**
 * What the kernel's host does after a call that broke down, also when the call only said that its Worker has to stop. False when
 * that has broken down too, or has said so itself.
 */
export function tidy(
  kernel: Kernel,
  { wasCutOff }: Pick<Context<unknown>, "wasCutOff">,
  files?: Files,
): boolean {
  try {
    if (files) files.waiter = Waiter.NOBODY
    kernel.core?.abandon()
    kernel.abandon()
    files?.closeKept()
  } catch (error) {
    if (error instanceof Condemned || wasCutOff(error)) return false
    throw error
  }
  return true
}
