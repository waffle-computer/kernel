import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { isolationRules } from "./isolation.ts"
import type { KernelTables } from "./processes.ts"
import type { Tables } from "./tables.ts"
import { check, checkHeld, type Locked } from "./store.ts"
import { auditKernel } from "./kernel.ts"
import { auditFiles } from "./files.ts"

/** Every rule, on a system where no program runs. */
export function brokenRules(kernel: KernelTables, files: Tables): string[] {
  return auditKernel(kernel).concat(
    auditFiles(kernel, files),
    check(files),
    isolationRules(kernel, files, true),
  )
}

/** Every rule that also holds while programs run. The caller has the lock, and has it no more afterwards. */
export function brokenRulesLocked(kernel: KernelTables, files: Required<Locked>): string[] {
  try {
    return auditKernel(kernel, { locked: true }).concat(
      isolationRules(kernel, files, false),
      checkHeld(files),
    )
  } finally {
    files.lock.drop()
  }
}

/** After a simulation ends there is no Worker to instantiate or lock to acquire. */
export function brokenRulesIn(memory: SharedArrayBuffer, at: KernelLayout): string[] {
  const words = new Int32Array(memory)
  return brokenRules({ words, at }, { memory, at, w: words.subarray(at.base) })
}
