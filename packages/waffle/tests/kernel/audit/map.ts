import { DIRECT_PAGES, InodeField, PAGE_WORDS } from "../../../kernel/tables/store.ts"
import type { Tables } from "./tables.ts"

/**
 * A zero is a hole. A negative leaf names a block or a place. A map still on disk
 * leaves the leaf unknown, even when the map marker looks like a block number.
 */
export function pageAt(
  { w, at }: Pick<Tables, "w" | "at">,
  row: number,
  page: number,
): number | undefined {
  const entry = (map: number, index: number): number | undefined => {
    if (map < 0) return undefined
    if (map === 0) return 0
    // An out-of-range pointer is invalid. Only a map on disk can hide an entry.
    return w[at.page + map * PAGE_WORDS + index] ?? Number.NaN
  }
  if (page < DIRECT_PAGES) return w[row + InodeField.DIRECT + page]
  const near = page - DIRECT_PAGES
  if (near < PAGE_WORDS) return entry(w[row + InodeField.INDIRECT]!, near)
  const far = near - PAGE_WORDS
  const map = entry(w[row + InodeField.DOUBLE]!, Math.floor(far / PAGE_WORDS))
  return map === undefined ? undefined : entry(map, far % PAGE_WORDS)
}
