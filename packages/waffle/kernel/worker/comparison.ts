import "../core-install.ts"
import { CombinedCalls, Files, Kernel } from "../core.ts"
import { addFeatures } from "../features.ts"
import type { Binding } from "./binding.ts"
import type { WorkerSetup } from "./join.ts"
import type { HostOptions } from "./options.ts"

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
