/** A system on real tables that has no Workers. Its files work, and a program that starts in it waits for good. */
import { addedTo } from "../../../../../kernel/core-install.ts"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import type { Machine } from "../../../../../kernel/page/api/page.ts"
import { AsRoot } from "../../../../../kernel/page/own/as-root.ts"
import { LastCalls } from "../../../../../kernel/page/own/last-calls.ts"
import { Files, Kernel, kernelLayout, newMemory, PAGE_OWNER, SharedStore } from "../../../core.ts"

const SIZES = { pages: 512, processes: 64 }
const FOLDERS = ["/bin", "/etc", "/tmp"]

/** `stop` says at the end whether all files were saved. */
export function machineOf(stop: () => Promise<boolean> = () => Promise.resolve(true)): Machine {
  const at = kernelLayout(SIZES)
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const files = new Files(memory, at, PAGE_OWNER + 1)
  for (const path of FOLDERS) files.makeDirs(path)
  files.lock.mayPark = kernel.mutex.mayPark = false
  return {
    kernel,
    files,
    image: new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) }),
    watches: () => addedTo(kernel).watches,
    stop,
  }
}
/** What the page does in these files for the system, in a runtime that doesn't end. */
export const rootOf = (files: Files): AsRoot => new AsRoot(files, new LastCalls(files.w, 0))
