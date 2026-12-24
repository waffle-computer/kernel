/** What the groups of calls share: the parts of a runtime once it has started, and what it was asked for. */
import type { RuntimeOptions } from "../../../runtime.ts"
import type { Files, FileWatches, Kernel, PageFiles } from "../../core.ts"
import type { SystemImage } from "../../late/system-image.ts"
import type { Ending } from "../own/ending.ts"
import type { Notices } from "../own/notices.ts"
import type { PageProcess, Prepare } from "../own/process.ts"
import type { PageStore } from "../own/store.ts"

/** A system with its Workers. A test may give one without any. */
export interface Machine {
  readonly kernel: Kernel
  readonly files: Files
  /** What the page asks the core in Rust about files, if there is one. */
  readonly filesInRust: () => PageFiles | undefined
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
