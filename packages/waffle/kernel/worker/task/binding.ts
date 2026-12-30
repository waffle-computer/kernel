/** What all programs of a Worker share: its place in the tables, their pending questions, and the core that makes their calls. */
import type { RustCore } from "../../core.ts"
import type { RustCalls } from "../../core/host/rust-calls.ts"
import type { WorkerFiles } from "../../core/host/worker-files.ts"
import type { WorkerInRust } from "../../core/host/worker-in-rust.ts"
import type { SystemImage } from "../../late/system-image.ts"
import type { Lifecycle } from "./spawn.ts"

export type WorkerKernel = WorkerInRust
export type WorkerCalls = RustCalls

/** Made once for the lifetime of the Worker. */
export interface Binding {
  readonly kernel: WorkerKernel
  readonly files: WorkerFiles
  readonly core: RustCore
  calls(image: SystemImage, lifecycle: Lifecycle): WorkerCalls
}
