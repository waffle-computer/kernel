import { pageWafflify } from "../../interrupt/wafflify-prepare.js"
import { createRuntimeWith, type Runtime, type RuntimeOptions } from "../../runtime.js"

/** A runtime that prepares programs with Wafflify instead of the TypeScript rewriter, for comparison. */
export function createWafflifyTestRuntime(options: RuntimeOptions = {}): Runtime {
  return createRuntimeWith(options, undefined, undefined, pageWafflify)
}
