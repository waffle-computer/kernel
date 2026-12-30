/** What a program that nobody vouches for goes through before the kernel prepares it. It is loaded with the first of them. */
import { inspectDefaultLauncherAbi } from "../../../core/preview1-abi.ts"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import type { Admit } from "./admitted.ts"

/**
 * Refuses one that could begin but not work: with an import that nobody has or that has another type, or without a `_start`
 * that the kernel can call. Whoever starts it hears of that. Later nobody would, because the program before it is gone.
 */
export const admit: Admit = (source, options) => {
  const abi = inspectDefaultLauncherAbi(source, { rewritten: false })
  if (!abi.valid) throw new WebAssembly.CompileError(abi.reason)
  return rewriteInterruptsOwned(source, options)
}
