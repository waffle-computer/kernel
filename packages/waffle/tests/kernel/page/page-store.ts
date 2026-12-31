/** A store without a disk, what a page has of it, programs beside it, and somebody who can keep the lock. */
import { formatFiles, PageInRust } from "../core.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import type { BellOf } from "../../../kernel/tables/process.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { brokenTable } from "../../../kernel/page/own/broken-table.ts"
import { attachHandles, pageInTypeScript } from "../../../kernel/page/own/page-in-typescript.ts"
import { pageFiles } from "../../../kernel/page/page-files.ts"
import { PageWatches } from "../../../kernel/page/page-watch.ts"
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
  { memory, core: modules }: TestMemory,
  lastCalls = NO_END,
  bell?: BellOf,
  step?: () => void,
) {
  const page = modules
    ? new PageInRust.Owner(memory, at, bell, (owner) => pageCore(owner, modules, step)!)
    : pageInTypeScript(memory, at, bell)
  page.broken.errorOf = brokenTable
  const core = page instanceof PageInRust.Owner ? page.page : undefined
  const files = pageFiles(memory, at, lastCalls, core?.files)
  const tables = attachHandles(page, files)
  const beside = new Beside(memory, at)
  return { page, files, beside, tables, core }
}

export function pageStore(lastCalls = NO_END) {
  const store = emptyPage(lastCalls)
  const { page, files, tables, core } = store
  const words = page.words.subarray(page.at.base)
  const lock = new LockKeeper(page, KEEPER)
  const inRust = core?.watches
  const watches = new PageWatches(page, files, tables, inRust)
  return { ...store, words, lock, inRust, watches }
}
export type PageStore = ReturnType<typeof pageStore>
