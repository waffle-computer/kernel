import type { CombinedCalls, Kernel, RustCore } from "../core.ts"
import type { RustCalls } from "../core/host/rust-calls.ts"
import type { WorkerInRust } from "../core/host/worker-in-rust.ts"
import type { SystemImage } from "../late/system-image.ts"
import type { Lifecycle } from "./task/spawn.ts"

export type WorkerKernel = Kernel | WorkerInRust
export type WorkerCalls = CombinedCalls | RustCalls

/** One choice for the lifetime of the Worker. All programs share the same tables and pending questions. */
export interface Binding<C extends WorkerCalls = WorkerCalls> {
  readonly kernel: C["kernel"]
  readonly files: C["files"]
  readonly core: RustCore | undefined
  calls(image: SystemImage, lifecycle: Lifecycle, step?: () => void): C
}
