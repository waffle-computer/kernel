/** What the disk Worker has answered to those who list a directory with a table, and the pages that are kept for that. */
import { FileType } from "../../../kernel/tables/files.ts"
import { DIRENT } from "../../../kernel/core/area.ts"
import {
  ANSWER_BYTES,
  ANSWER_ENTRIES,
  ANSWER_LOAD,
  ANSWER_PAGES,
  ANSWER_TABLES,
  Head,
  InodeField as I,
  type Layout,
  LoadField,
  PAGE,
  PAGE_WORDS,
  PageField as P,
} from "../../../kernel/tables/store.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import type { Say, Tables } from "./tables.ts"

const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
/** The pages of a list, or as many as there are in memory when it has no end. */
function pagesOf(w: Int32Array, at: Layout, first: Head): readonly number[] {
  const pages: number[] = []
  for (let page = w[first]!; page > 0 && page < at.pages && pages.length < at.pages;) {
    pages.push(page)
    page = w[at.pageTable + page * P.WORDS + P.AGAIN]!
  }
  return pages
}
/** How many directories have a table. One that was removed keeps it until the next save, and its row has no mode any more. */
function tablesIn({ w, at }: Tables): number {
  let count = 0
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const row = at.inode + ino * I.WORDS
    const mode = w[row + I.MODE]!
    const isDirectory = mode === 0 || mode >>> TYPE_SHIFT === FileType.DIR
    if (isDirectory && w[row + I.AWAY] !== 0) count++
  }
  return count
}

export function checkAnswers(store: Tables, say: Say): void {
  const { w, at } = store
  const kept = pagesOf(w, at, Head.ANSWERS_KEPT)
  checkKept(store, kept, say)
  const wordOf = (page: number, word: number): number => w[at.page + page * PAGE_WORDS + word]!
  const loads = (at.undo - Head.LOADS) / LoadField.WORDS
  /** The pages of one answer are behind each other, so each of these begins one. */
  const begun = new Set<number>()
  const check = (page: number, load: number, before: number | undefined): void => {
    if (load < FIRST_PROCESS_LOAD || load >= loads) say(`page ${page} answers question ${load}`)
    checkEntries(store, page, wordOf(page, ANSWER_BYTES), say)
    if (before !== undefined && wordOf(before, ANSWER_LOAD) === load) return
    if (begun.has(load)) say(`question ${load} has two answers`)
    begun.add(load)
  }
  const answers = pagesOf(w, at, Head.ANSWERS_FIRST)
  for (const [i, page] of answers.entries()) check(page, wordOf(page, ANSWER_LOAD), answers[i - 1])
  for (const [i, page] of kept.entries()) {
    const load = wordOf(page, ANSWER_LOAD)
    if (load !== 0) check(page, load, kept[i - 1])
  }
}
function checkKept(store: Tables, kept: readonly number[], say: Say): void {
  const { w, at } = store
  const tables = tablesIn(store)
  const want = tables > 0 ? ANSWER_PAGES : 0
  if (kept.length !== want) say(`${kept.length} pages are kept for answers, want ${want}`)
  if (kept.length === 0) return
  const counted = w[at.page + kept[0]! * PAGE_WORDS + ANSWER_TABLES]
  if (counted !== tables)
    say(`${counted} directories count as with a table, and ${tables} have one`)
}
/** They are whole, and in the order of their cookies. */
function checkEntries({ w, at }: Tables, page: number, bytes: number, say: Say): void {
  const room = PAGE - ANSWER_ENTRIES * WORD_BYTES
  if (bytes < 0 || bytes > room) return say(`page ${page} has ${bytes} bytes of entries`)
  const first = (at.page + page * PAGE_WORDS + ANSWER_ENTRIES) * WORD_BYTES + w.byteOffset
  const view = new DataView(w.buffer, first, bytes)
  let last = 0n
  let from = 0
  while (from + DIRENT.NAME <= bytes) {
    const cookie = view.getBigUint64(from + DIRENT.GO_ON, true)
    if (cookie <= last) say(`page ${page} has an entry ${cookie} behind ${last}`)
    last = cookie
    from += DIRENT.NAME + view.getUint32(from + DIRENT.NAME_BYTES, true)
  }
  if (from !== bytes) say(`page ${page} has a part of an entry`)
}
