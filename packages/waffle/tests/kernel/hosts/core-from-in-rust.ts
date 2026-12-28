/** What Workers have in the place of `kernel/core/core-from.ts` in a site that has the core in Rust. */
import { RustCore } from "../../../kernel/core/core.ts"
import type {
  coreFrom as shipped,
  diskFrom as shippedForDisks,
} from "../../../kernel/core/core-from.ts"
import { DiskCore, inRust } from "../../../kernel/core/disk/disk.ts"

export { LaneCore } from "../../../kernel/core/lane-core.ts"
export const coreFrom: typeof shipped = (modules) =>
  modules && ((around) => new RustCore(modules, around))
export const diskFrom: typeof shippedForDisks = (modules) =>
  modules &&
  ((around) => {
    const core = new DiskCore(new RustCore(modules, around))
    return { make: inRust(core), answered: () => core.answered() }
  })
