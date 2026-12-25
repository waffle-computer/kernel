/** A store without a disk, what a page has of it, and a Worker. */
import {
  Files,
  FilesInRust,
  Kernel,
  PAGE_OWNER,
  SharedStore,
  WatchesInRust,
  kernelLayout,
} from "../core.ts"
import { watchesFor } from "../../../kernel/core-install.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { PageWatches } from "../../../kernel/page/page-watch.ts"
import { memoryFor, pageCore } from "./api/memory.ts"
import { NO_END } from "./api/start-later.ts"

export function pageStore() {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const { memory, core: modules } = memoryFor(at)
  SharedStore.format(memory, at, false)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const core = pageCore(page, modules)
  const files = new PageFiles(memory, at, NO_END, core && new FilesInRust(core))
  page.mutex.mayPark = false
  page.handles = files
  const words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const worker = new Kernel(memory, at, 0)
  const theirs = new Files(memory, at, worker.worker + 1)
  worker.handles = theirs
  const inRust = core && new WatchesInRust(core)
  const tables = watchesFor(page, files)
  const watches = new PageWatches(page, files, tables, inRust)
  return { page, files, words, worker, theirs, tables, inRust, watches }
}
export type PageStore = ReturnType<typeof pageStore>
