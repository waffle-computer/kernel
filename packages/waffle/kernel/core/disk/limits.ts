import { AWAY_MOST_PAGES } from "../../tables/store.ts"

/** Stops between holds of the lock, and room in the page cache for directory tables. */
export interface NameLimits {
  readonly atOnce: number
  readonly listedAtOnce: number
  /** Data pages in one table, a power of two. */
  readonly tablePages: number
  /** All tables, including their index pages. Above the first limit try to reclaim old ones. */
  readonly tablePagesLimit: number
  readonly tablePagesMost: number
}

export const limitsFor = (pages: number): NameLimits => ({
  atOnce: 64,
  listedAtOnce: 256,
  tablePages: AWAY_MOST_PAGES,
  tablePagesLimit: Math.floor(pages / 4),
  tablePagesMost: Math.floor(pages / 2),
})
