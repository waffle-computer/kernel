/** A store without a disk, what a page has of it, and a Worker. */
import { Files, Kernel, PAGE_OWNER, SharedStore, kernelLayout, newMemory } from "../core.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { NO_END } from "./api/start-later.ts"

export function pageStore() {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const files = new PageFiles(memory, at, NO_END)
  page.mutex.mayPark = false
  page.handles = files
  const words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const worker = new Kernel(memory, at, 0)
  const theirs = new Files(memory, at, worker.worker + 1)
  worker.handles = theirs
  return { page, files, words, worker, theirs }
}
