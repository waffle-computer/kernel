/** All lists of orders of the lock, and the faults that are looked for in them. */
import { livesSearches } from "./lives/orders.ts"
import type { Search } from "./scripted.ts"
import { turnSearches } from "./turns/orders.ts"

export const lockSearches = {
  ...turnSearches,
  ...livesSearches,
} satisfies Readonly<Record<string, Search>>
export const ONLY_IN_ORDERS = {
  "looked-at-then-taken-over": "last-win",
  "freed-for-a-stopped-one-and-nobody-told": "last-win",
  "freed-for-a-stopped-one-and-nobody-woken": "last-win",
  "told-to-stop-and-tidies-up-under-the-lock": "tidies-after-last-win",
  "told-to-stop-and-wins-the-lock-again": "last-win",
  "told-to-stop-and-takes-the-lock-at-its-end": "last-win",
  "told-to-stop-and-keeps-what-it-had-left": "tidies-after-last-win",
  "told-to-stop-and-takes-the-lock-to-free-files": "seeks-after-stop",
  "given-up-without-a-second-wait": "page-gets-the-lock-late",
  "given-up-and-nothing-inherited": "page-gets-the-lock-late",
} satisfies Readonly<Record<string, keyof typeof lockSearches>>
