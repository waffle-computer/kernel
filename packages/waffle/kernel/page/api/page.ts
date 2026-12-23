/** What the groups of calls share: the parts of a runtime once it has started, and what it was asked for. */
import type { Runtime, RuntimeFilesystem, RuntimeOptions } from "../../../runtime.ts"
import type { Files, FileWatches, Kernel } from "../../core.ts"
import type { SystemImage } from "../../late/system-image.ts"
import type { Ending } from "../own/ending.ts"
import type { Notices } from "../own/notices.ts"
import type { PageProcess, Prepare } from "../own/process.ts"
import type { PageStore } from "../own/store.ts"

/** A system with its Workers. A test may give one without any. */
export interface Machine {
  readonly kernel: Kernel
  readonly files: Files
  readonly image: SystemImage
  readonly watches: () => FileWatches | undefined
  readonly prepare: Prepare
  /** Answers whether all files were saved. */
  readonly stop: () => Promise<boolean>
}
/** `onError` hears of what no call can answer with. */
export type StartMachine = (
  options: RuntimeOptions,
  onError: (error: unknown) => void,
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
}

/** Calls of main's runtime that go with the old kernel, or that the owner may let go. See "What goes" in the design. */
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
