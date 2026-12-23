/** What the groups of calls share: the parts of a runtime once it has started, and what it was asked for. */
import type { Runtime, RuntimeFilesystem, RuntimeOptions } from "../../../runtime.ts"
import type { Files, FileWatches, Kernel } from "../../core.ts"
import type { Supplier } from "../../late/pending.ts"
import type { SystemImage } from "../../late/system-image.ts"
import type { Ending } from "../own/ending.ts"
import type { Notices } from "../own/notices.ts"
import type { PageProcess, Prepare } from "../own/process.ts"
import type { PageStore } from "../own/store.ts"
import type { Supplies } from "../own/supplies.ts"

/** A system with its Workers. A test may give one without any. */
export interface Machine {
  readonly kernel: Kernel
  readonly files: Files
  readonly image: SystemImage
  readonly watches: () => FileWatches | undefined
  readonly prepare: Prepare
  /** Puts the contents into a file that waits for them. 0, also when it had them already, or -errno. */
  readonly bring: (ino: number, source: Int32Array, signal: AbortSignal) => Promise<number>
  /** Answers whether all files were saved. */
  readonly stop: () => Promise<boolean>
}
/** `onError` hears of what no call can answer with. `supplier` knows the contents of files that come later. */
export type StartMachine = (
  options: RuntimeOptions,
  onError: (error: unknown) => void,
  supplier: Supplier,
) => Promise<Machine>
export interface Started extends Machine {
  readonly process: PageProcess
  readonly store: PageStore
  readonly notices: Notices
}
export interface Page {
  readonly options: RuntimeOptions
  /** Rejects when the system could not start. */
  readonly started: Promise<Started>
  readonly ending: Ending
  readonly supplies: Supplies
  /** Settled when the programs that the options name can be found. The first command waits for it. */
  installed: Promise<unknown>
}

/** Calls of today's runtime that this one doesn't have. */
export type GoneCall =
  | "createViewPort"
  | "hostIdentity"
  | "identities"
  | "operationDiagnostics"
  | "processes"
  | "registerHostAdapter"
  | "retainConsumer"
export type GoneFileCall =
  | "connect"
  | "createIdentity"
  | "drain"
  | "flush"
  | "fork"
  | "quiesce"
  | "reap"
  | "revoke"
export type GoneOption = "hostIdentity" | "observeOperations" | "onProcessAdmission" | "processHost"

export type KernelRuntime = Omit<Runtime, GoneCall | "filesystem"> & {
  readonly filesystem: KernelFilesystem
}
export type KernelFilesystem = Omit<RuntimeFilesystem, GoneFileCall>
