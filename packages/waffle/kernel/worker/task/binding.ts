import "../../core-install.ts"
import { CombinedCalls, Files, Kernel, type RustCore } from "../../core.ts"
import { addFeatures } from "../../features.ts"
import type { WorkerSetup } from "../join.ts"
import type { HostOptions } from "../options.ts"
import type { RustCalls } from "../../core/host/rust-calls.ts"
import type { WorkerInRust } from "../../core/host/worker-in-rust.ts"
import type { SystemImage } from "../../late/system-image.ts"
import type { Lifecycle } from "./spawn.ts"

export type WorkerKernel = Kernel | WorkerInRust
export type WorkerCalls = CombinedCalls | RustCalls

/** One choice for the lifetime of the Worker. All programs share the same tables and pending questions. */
export interface Binding<C extends WorkerCalls = WorkerCalls> {
  readonly kernel: C["kernel"]
  readonly files: C["files"]
  readonly core: RustCore | undefined
  calls(image: SystemImage, lifecycle: Lifecycle, step?: () => void): C
}

export function comparison(
  kernel: Kernel,
  files: Files,
  make?: HostOptions["core"],
): Binding<CombinedCalls> {
  const core = make?.(kernel)
  kernel.core = core
  core?.askThrough(files.questions)
  return {
    kernel,
    files,
    core,
    calls: (image, lifecycle, step) => new CombinedCalls(kernel, files, image, lifecycle, step),
  }
}

export function comparisonAt(
  { memory, at, number, bell, birth }: WorkerSetup,
  make?: HostOptions["core"],
): Binding<CombinedCalls> | undefined {
  addFeatures()
  const kernel = new Kernel(memory, at, number, bell)
  if (!kernel.isAllowed(birth)) return undefined
  return comparison(kernel, new Files(memory, at, number + 1), make)
}
