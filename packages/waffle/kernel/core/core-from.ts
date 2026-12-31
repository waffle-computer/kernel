/** What a Worker makes from the page's compiled modules. */
import { type Around, type CoreModules, RustCore } from "./core.ts"

export { bindWorker as workerInRust } from "./host/bind.ts"
export { LaneCore } from "./lane-core.ts"
export const coreFrom = (
  modules: CoreModules | undefined,
): ((around: Around) => RustCore) | undefined =>
  modules && ((around) => new RustCore(modules, around))
