/**
 * How a Worker makes its core of the modules that the page has sent. The Workers that ship have no JavaScript for the core in Rust,
 * because their pages don't ask for it yet. Those that a site builds for that core have another file in the place of this one.
 */
import type { bindWorker } from "./host/bind.ts"
import type { TableOwner } from "./host/table-owner.ts"
import type { MakeHelpers } from "../../store/disk/helpers.ts"
import type { Around, CoreModules, RustCore } from "./core.ts"
import type { LaneCore as InRust } from "./lane-core.ts"

/** What the disk Worker does in the tables that programs use too. */
export interface DiskParts {
  readonly make: MakeHelpers
  /** Wakes everybody who waits for the disk. */
  readonly answered: () => void
}

function insistOnNone(modules: CoreModules | undefined): undefined {
  if (modules) throw new Error("this Worker was built without the core in Rust")
}
export const workerInRust: typeof bindWorker | undefined = undefined
export const coreFrom = (
  modules: CoreModules | undefined,
): ((around: Around) => RustCore) | undefined => insistOnNone(modules)
/** Linking a disk instance does not touch the tables. Call the result only once the Worker may use its area. */
export const diskFrom = (
  modules: CoreModules | undefined,
  _around: TableOwner,
): (() => DiskParts) | undefined => insistOnNone(modules)
/** What the Worker of the lanes needs beside that. */
export const LaneCore: typeof InRust | undefined = undefined
