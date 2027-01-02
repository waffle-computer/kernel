import { objectGetPrototypeOf, rethrowStackExhaustion } from "./core.ts"

const rangeErrorPrototype = RangeError.prototype
/** What Firefox throws, as a plain string, when an allocation runs out of memory. */
const FIREFOX_OUT_OF_MEMORY = "out of memory"
/**
 * Whether `error` is what an engine throws for an allocation it cannot make. Only the error's own
 * prototype counts: guest code can put `RangeError.prototype` behind any other error's prototype.
 */
export function isFailedAllocation(error: unknown): boolean {
  if (error === FIREFOX_OUT_OF_MEMORY) return true
  if (typeof error !== "object" || error === null) return false
  try {
    return objectGetPrototypeOf(error) === rangeErrorPrototype
  } catch (refusal) {
    rethrowStackExhaustion(refusal)
    // A revoked proxy refuses even this read. It is no failed allocation.
    return false
  }
}

/** WebKit reports exhaustion of executable memory as a CompileError, even for valid code. */
export const isCompilerOutOfMemory = (error: unknown): boolean =>
  (error instanceof WebAssembly.CompileError || error instanceof WebAssembly.LinkError) &&
  /out of (executable )?memory/i.test(error.message)
