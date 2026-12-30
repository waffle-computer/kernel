/** A store without a disk, what a page has of it, programs beside it, and somebody who can keep the lock. */
import { formatFiles, PageInRust } from "../core.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import type { BellOf } from "../../../kernel/tables/process.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { brokenTable } from "../../../kernel/page/own/broken-table.ts"
import { attachHandles } from "../../../kernel/page/own/page-in-typescript.ts"
import { pageFiles } from "../../../kernel/page/page-files.ts"
import { PageWatches } from "../../../kernel/page/page-watch.ts"
import { selectedCore } from "../host-reply.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { memoryFor, pageCore, type TestMemory } from "./api/memory.ts"
import { NO_END } from "./api/start-later.ts"
import { Beside } from "./beside.ts"

/** No program runs in it. */
const KEEPER = 0

export function emptyPage(lastCalls = NO_END) {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const tables = memoryFor(at)
  formatFiles(tables.memory, at, Durable.NO)
  return pageTables(at, tables, lastCalls)
}

export function pageTables(
  at: KernelLayout,
  tables: TestMemory,
  lastCalls = NO_END,
  bell?: BellOf,
) {
  const { memory } = tables
  const modules = selectedCore(tables)
  const page = new PageInRust.Owner(memory, at, bell, (owner) => pageCore(owner, modules)!)
  page.broken.errorOf = brokenTable
  const core = page.page
  const files = pageFiles(memory, at, lastCalls, core.files)
  const attached = attachHandles(page, files)
  const beside = new Beside(memory, at)
  return { page, files, beside, tables: attached, core }
}

export function pageStore(lastCalls = NO_END) {
  const store = emptyPage(lastCalls)
  const { page, files, tables, core } = store
  const words = page.words.subarray(page.at.base)
  const lock = new LockKeeper(page, KEEPER)
  const inRust = core.watches
  const watches = new PageWatches(page, files, tables, inRust)
  return { ...store, words, lock, inRust, watches }
}
export type PageStore = ReturnType<typeof pageStore>
