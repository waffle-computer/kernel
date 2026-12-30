import { MAX_WORKERS, NO_BIRTH } from "../../tables/layout.ts"
import type { Binding } from "../../worker/task/binding.ts"
import type { WorkerSetup } from "../../worker/join.ts"
import type { HostOptions } from "../../worker/options.ts"
import { RustCalls } from "./rust-calls.ts"
import { WorkerFiles } from "./worker-files.ts"
import { WorkerInRust } from "./worker-in-rust.ts"

/** Linking clears this Worker's scratch area, so check its life before making the instance. */
export function bindWorker(
  {
    memory,
    at,
    number,
    bell,
    birth,
  }: Pick<WorkerSetup, "memory" | "at" | "number" | "bell" | "birth">,
  make: NonNullable<HostOptions["core"]>,
): Binding<RustCalls> | undefined {
  if (birth === NO_BIRTH || number < 0 || number >= MAX_WORKERS) return undefined
  const kernel = new WorkerInRust(memory, at, number, bell)
  if (!kernel.isAllowed(birth)) return undefined
  return bindOn(kernel, make)
}

/** Attach an instance to an owner that already has its table area. */
export function bindOn(
  kernel: WorkerInRust,
  make: NonNullable<HostOptions["core"]>,
): Binding<RustCalls> {
  const core = make(kernel)
  kernel.attach(core)
  const files = new WorkerFiles(kernel, core)
  return {
    kernel,
    files,
    core,
    calls: (image, lifecycle) => new RustCalls(kernel, files, image, lifecycle, core),
  }
}
