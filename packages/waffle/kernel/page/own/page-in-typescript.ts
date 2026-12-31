/** Only a comparison page installs feature tables and attaches file handles to its kernel. */
import { Kernel } from "../../core.ts"
import { watchesFor } from "../../core-install.ts"
import type { Scheduler } from "../../core/host/scheduler.ts"
import { addFeatures } from "../../features.ts"
import { PAGE_OWNER } from "../../tables/layout.ts"
import type { KernelLayout } from "../../tables/memory.ts"
import type { BellOf } from "../../tables/process.ts"
import type { PageFiles } from "../page-files.ts"
import { brokenTable } from "./broken-table.ts"

export function pageInTypeScript(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  bell?: BellOf,
): Kernel {
  addFeatures()
  const kernel = new Kernel(memory, at, PAGE_OWNER, bell)
  kernel.mutex.mayPark = false
  kernel.broken.errorOf = brokenTable
  return kernel
}

export function inTypeScript(kernel: Scheduler): Kernel {
  if (kernel instanceof Kernel) return kernel
  throw new Error("the page has no TypeScript kernel")
}

export function attachHandles(owner: Scheduler, files: PageFiles) {
  if (files.inRust) return undefined
  const kernel = inTypeScript(owner)
  kernel.handles = files
  return watchesFor(kernel, files)
}
