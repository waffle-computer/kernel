import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import {
  admittedModuleDiagnostics,
  compileInterruptible as compileInterruptibleInternal,
  InterruptModuleCache,
  type InterruptCompileOptions,
} from "./loader-internal.js"

export { admittedModuleDiagnostics, InterruptModuleCache }

/** @public The package exports it as part of `./testing/interrupt`. */
export function compileInterruptible(
  bytes: Uint8Array,
  profile: InterruptRewriteProfile = InterruptProfile.Ordinary,
  options?: InterruptCompileOptions,
): Promise<WebAssembly.Module> {
  return compileInterruptibleInternal(bytes, profile, options)
}
