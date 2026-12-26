/** A system on real tables that has no Workers. Its files work, and a program that starts in it waits for good. */
import { addedTo } from "../../../../../kernel/core-install.ts"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import type { Machine } from "../../../../../kernel/page/api/page.ts"
import { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { Kernel, kernelLayout, PAGE_OWNER, SharedStore, StoreErrno } from "../../../core.ts"
import { memoryFor, pageCore } from "../memory.ts"
import { NO_END } from "../start-later.ts"

const SIZES = { pages: 512, processes: 64 }
const FOLDERS = ["/bin", "/dev", "/etc", "/tmp"]

/** `stop` says at the end whether all files were saved. */
export function machineOf(
  stop: () => Promise<boolean> = () => Promise.resolve(true),
  lastCalls = NO_END,
): Machine {
  const at = kernelLayout(SIZES)
  const { memory, core: modules } = memoryFor(at)
  SharedStore.format(memory, at, false)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const core = pageCore(kernel, modules)
  const files = new PageFiles(memory, at, lastCalls, core?.files)
  for (const path of FOLDERS) files.makeDirs(path)
  kernel.mutex.mayPark = false
  return {
    kernel,
    files,
    core,
    image: new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) }),
    watches: () => addedTo(kernel).watches,
    bring: () => Promise.resolve(-StoreErrno.IO),
    serveGraphics: () => {},
    dropGraphics: () => {},
    compileAhead: () => Promise.resolve(),
    placeCopies: () => {},
    packedProblem: () => undefined,
    openLanes: () => Promise.reject(new Error("no program can start here")),
    stop,
  }
}
