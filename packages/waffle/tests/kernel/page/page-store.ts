/** A store without a disk, what a page has of it, programs beside it, and somebody who can keep the lock. */
import { Kernel, formatFiles } from "../core.ts"
import { PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { watchesFor } from "../../../kernel/core-install.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { PageWatches } from "../../../kernel/page/page-watch.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { memoryFor, pageCore } from "./api/memory.ts"
import { NO_END } from "./api/start-later.ts"
import { Beside } from "./beside.ts"

/** No program runs in it. */
const KEEPER = 0

export function pageStore(lastCalls = NO_END) {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const { memory, core: modules } = memoryFor(at)
  formatFiles(memory, at, Durable.NO)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const core = pageCore(page, modules)
  const files = new PageFiles(memory, at, lastCalls, core?.files)
  page.mutex.mayPark = false
  page.handles = files
  const words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const lock = new LockKeeper(page, KEEPER)
  const beside = new Beside(memory, at)
  const inRust = core?.watches
  const tables = watchesFor(page, files)
  const watches = new PageWatches(page, files, tables, inRust)
  return { page, files, words, lock, beside, tables, core, inRust, watches }
}
export type PageStore = ReturnType<typeof pageStore>
