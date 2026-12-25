/** All lists of orders, and the faults that need them. */
import { livesSearches } from "./lives/orders.ts"
import type { Search } from "./scripted.ts"
import { turnSearches } from "./turns/orders.ts"

export const searches: Readonly<Record<string, Search>> = { ...turnSearches, ...livesSearches }
export function searchNamed(name: string): Search {
  const search = searches[name]
  if (search) return search
  throw new Error(`No search ${name}, only: ${Object.keys(searches).join(", ")}`)
}
/** Hardly any seed comes to these faults. Which search finds each. */
export const ONLY_IN_ORDERS: Readonly<Record<string, string>> = {
  "mark-taken-back-counts-as-a-turn": "mark-taken-back",
  "new-mark-taken-back-at-once": "page-gives-up-twice",
  "looked-at-then-taken-over": "last-win",
  "freed-for-a-stopped-one-and-nobody-told": "last-win",
}
