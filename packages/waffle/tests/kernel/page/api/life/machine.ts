/** A system on real tables that has no Workers. Its files work, and a program that starts in it waits for good. */
import { addedTo } from "../../../../../kernel/core-install.ts"
import { Making, type Order } from "../../../../../kernel/core/making.ts"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import type { Machine } from "../../../../../kernel/page/api/page.ts"
import { brokenTable } from "../../../../../kernel/page/own/broken-table.ts"
import { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { Durable } from "../../../../../kernel/tables/store.ts"
import { formatFiles, Kernel } from "../../../core.ts"
import { kernelLayout } from "../../../../../kernel/tables/memory.ts"
import { PAGE_OWNER } from "../../../../../kernel/tables/layout.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { Beside } from "../../beside.ts"
import { memoryFor, pageCore } from "../memory.ts"
import { NO_END } from "../start-later.ts"

const SIZES = { pages: 512, processes: 64 }
const FOLDERS: readonly Order[] = ["/bin", "/dev", "/etc", "/tmp"].map((path) => ({
  kind: Making.DIRECTORY,
  path,
}))

export interface TestMachine extends Machine {
  /** Other programs, and root. */
  readonly beside: Beside
}
/** `stop` says at the end whether all files were saved. */
export function machineOf(
  stop: Machine["stop"] = async () => true,
  lastCalls = NO_END,
): TestMachine {
  const at = kernelLayout(SIZES)
  const { memory, core: modules } = memoryFor(at)
  formatFiles(memory, at, Durable.NO)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const core = pageCore(kernel, modules)
  const files = new PageFiles(memory, at, lastCalls, core?.files)
  const beside = new Beside(memory, at)
  beside.make(FOLDERS)
  // As in `System`: a page may not sleep, and it says which table is broken.
  kernel.mutex.mayPark = false
  kernel.broken.errorOf = brokenTable
  return {
    kernel,
    files,
    core,
    beside,
    image: new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) }),
    watches: () => addedTo(kernel).watches,
    bring: () => Promise.resolve(-StoreErrno.IO),
    serveGraphics: () => {},
    dropGraphics: () => {},
    compileAhead: () => Promise.resolve(),
    placeCopies: () => {},
    offerBytes: () => () => Promise.resolve(),
    remember: () => {},
    packedProblem: () => undefined,
    openLanes: () => Promise.reject(new Error("no program can start here")),
    stop,
  }
}
