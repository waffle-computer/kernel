import { MAX_WORKERS, NO_BIRTH } from "../../tables/layout.ts"
import type { Binding } from "../../worker/task/binding.ts"
import type { WorkerSetup } from "../../worker/start/join.ts"
import type { Around, RustCore } from "../core.ts"
import { RustCalls } from "./rust-calls.ts"
import { WorkerFiles } from "./worker-files.ts"
import { WorkerInRust } from "./worker-in-rust.ts"

/** A test makes one that counts the calls and can be stopped in the middle. */
type MakeCore = (around: Around) => RustCore

/** Linking clears this Worker's scratch area, so check its life before making the instance. */
export function bindWorker(
  {
    memory,
    at,
    number,
    bell,
    birth,
  }: Pick<WorkerSetup, "memory" | "at" | "number" | "bell" | "birth">,
  make: MakeCore,
): Binding | undefined {
  if (birth === NO_BIRTH || number < 0 || number >= MAX_WORKERS) return undefined
  const kernel = new WorkerInRust(memory, at, number, bell)
  if (!kernel.isAllowed(birth)) return undefined
  return bindOn(kernel, make)
}

/** Attach an instance to an owner that already has its table area. */
export function bindOn(kernel: WorkerInRust, make: MakeCore): Binding {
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
