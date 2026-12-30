/** What Workers have in the place of `kernel/core/core-from.ts` in a site that has the core in Rust. */
import { areaOf } from "../../../kernel/core/tables.ts"
import { type Imports, RustCore } from "../../../kernel/core/core.ts"
import type {
  coreFrom as shipped,
  diskFrom as shippedForDisks,
} from "../../../kernel/core/core-from.ts"
import { DiskCore, inRust } from "../../../kernel/core/disk/disk.ts"

export { bindWorker as workerInRust } from "../../../kernel/core/host/bind.ts"
export { LaneCore } from "../../../kernel/core/lane-core.ts"
export const coreFrom: typeof shipped = (modules) =>
  modules && ((around) => new RustCore(modules, around))
export const diskFrom = ((modules, around, sim: Imports = {}) => {
  if (!modules) return undefined
  const area = areaOf(modules, around.at, around.worker)
  const instance = new RustCore(modules, around, sim, area)
  return () => {
    // The previous Worker may have ended halfway through a call.
    area.fill(0)
    // A host-side unlock must serve the same terminal notes as an unlock inside Rust.
    around.mutex.onDropped = () => {
      if (!around.broken.found()) instance.lookAfter()
    }
    const core = new DiskCore(instance)
    return { make: inRust(core), answered: () => core.answered() }
  }
}) satisfies typeof shippedForDisks
