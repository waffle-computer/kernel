/** What Workers have in the place of `kernel/worker/core-from.ts` in a site that has the core in Rust. */
import { RustCore } from "../../../kernel/core/core.ts"
import type { coreFrom as shipped } from "../../../kernel/worker/core-from.ts"

export const coreFrom: typeof shipped = (modules) =>
  modules && ((around) => new RustCore(modules, around))
