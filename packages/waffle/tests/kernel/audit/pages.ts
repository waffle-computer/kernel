import { Head, PageField as P, PageState, type Layout } from "../../../kernel/tables/store.ts"
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import type { Say, Tables } from "./tables.ts"
import type { Lists } from "./lists.ts"

/** The allocator takes rows above the high-water mark without looking at their contents. */
export function checkHighWater(w: Int32Array, say: Say) {
  return (what: string, head: Head, rows: Iterable<number>): void => {
    for (const row of rows) if (row >= w[head]!) say(`${what} ${row} is in use, and above all`)
  }
}

export function checkPages(
  { w, at }: Tables,
  { freePages, dirtyPages }: Lists,
  pagesSeen: ReadonlyMap<number, number>,
  say: Say,
): void {
  const inUse = checkHighWater(w, say)
  const { held, aside } = heldPages(w, at, say)
  inUse("page", Head.PAGE_HIGH, pagesSeen.keys())
  inUse("page for a write", Head.PAGE_HIGH, held)
  inUse("page set aside", Head.PAGE_HIGH, aside)
  let waiting = 0
  for (let page = 1; page < w[Head.PAGE_HIGH]!; page++) {
    const state = w[at.pageTable + page * P.WORDS + P.STATE]!
    const isMarked = !freePages.has(page) && (state & PageState.HELD) !== 0
    if (isMarked !== held.has(page))
      say(
        `page ${page} is ${isMarked ? "marked, and nobody has taken it" : "taken, and not marked"}`,
      )
    if (held.has(page) && (pagesSeen.has(page) || freePages.has(page)))
      say(`page ${page} is taken for a write and ${freePages.has(page) ? "free" : "in a file"}`)
    if (aside.has(page) && freePages.has(page)) say(`page ${page} is set aside and free`)
    const dropped = !freePages.has(page) && (state & PageState.DROPPED) !== 0
    if (dropped) waiting++
    const isDirty = (state & PageState.DIRTY) !== 0
    if (!freePages.has(page) && isDirty !== dirtyPages.has(page))
      say(`page ${page} says wrongly whether the disk has it`)
    if (!pagesSeen.has(page) && !freePages.has(page) && !dropped && !held.has(page))
      say(`page ${page} lost`)
  }
  let again = 0
  for (
    let page = w[Head.PAGE_AGAIN]!;
    page !== 0 && again <= at.pages;
    page = w[at.pageTable + page * P.WORDS + P.AGAIN]!, again++
  ) {
    if (
      w[at.pageTable + page * P.WORDS + P.STATE] !== (PageState.DIRTY | PageState.DROPPED) ||
      !dirtyPages.has(page)
    )
      say(`page ${page} is not one to take again`)
  }
  let unused = 0
  for (const page of dirtyPages)
    if ((w[at.pageTable + page * P.WORDS + P.STATE]! & PageState.DROPPED) !== 0) unused++
  if (again !== unused) say(`${again} pages to take again, want ${unused}`)
  // A page set aside is already counted in its file or among the dropped pages.
  const left = at.pages - 1 - pagesSeen.size - waiting - held.size
  if (w[Head.PAGES_LEFT] !== left) say(`${w[Head.PAGES_LEFT]} pages left, want ${left}`)
  if (w[Head.DIRTY_PAGE_COUNT] !== dirtyPages.size)
    say(`${w[Head.DIRTY_PAGE_COUNT]} dirty pages, list has ${dirtyPages.size}`)
}

/**
 * Only the disk Worker also uses its list for frozen copies, and it has others for the table of a directory and for what it answers.
 * Each page may be in one list, once.
 */
function heldPages(w: Int32Array, at: Layout, say: (what: string) => void) {
  const held = new Set<number>()
  const aside = new Set<number>()
  const visit = (first: number): void => {
    for (let page = w[first]!; page !== 0; page = w[at.pageTable + page * P.WORDS + P.AGAIN]!) {
      if (!(page > 0 && page < at.pages)) {
        say(`invalid page ${page} on a Worker's list`)
        break
      }
      if (held.has(page) || aside.has(page)) {
        say(`page ${page} is taken twice`)
        break
      }
      const state = w[at.pageTable + page * P.WORDS + P.STATE]!
      if (first !== Head.HELD + DISK_OWNER || state === PageState.HELD) {
        held.add(page)
        continue
      }
      if (state !== PageState.FROZEN && state !== (PageState.FROZEN | PageState.DROPPED)) {
        say(`page ${page} has invalid state ${state} on the disk Worker's list`)
        break
      }
      aside.add(page)
    }
  }
  for (let first: number = Head.HELD; first < Head.LOADS; first++) visit(first)
  for (const first of [Head.AWAY_FIRST, Head.ANSWERS_FIRST, Head.ANSWERS_KEPT]) visit(first)
  return { held, aside }
}
