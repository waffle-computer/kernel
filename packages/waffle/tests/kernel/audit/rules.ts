import { type Files, type Kernel, newRules } from "../core.ts"
import { check } from "./store.ts"
import { auditKernel } from "./kernel.ts"
import { auditFiles } from "./files.ts"

/** Every rule, on a system where no program runs. */
export function brokenRules(kernel: Kernel, files: Files): string[] {
  return auditKernel(kernel).concat(
    auditFiles(kernel, files),
    check(files),
    newRules(kernel, files, true),
  )
}

/** Every rule that also holds while programs run. The caller has the lock, and has it no more afterwards. */
export function brokenRulesLocked(kernel: Kernel, files: Files): string[] {
  return auditKernel(kernel, { locked: true }).concat(newRules(kernel, files, false), check(files))
}
