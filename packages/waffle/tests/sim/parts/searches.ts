/** All lists of orders of the parts. */
import type { Search } from "../lock/scripted.ts"
import { epollSearches } from "./epoll/orders.ts"
import { fastSearches } from "./fast/orders.ts"
import { fileLockSearches } from "./file-locks/orders.ts"
import { maskSearches } from "./mask/orders.ts"
import { pipeSearches } from "./pipe/orders.ts"
import { terminalSearches } from "./terminal/orders.ts"

export const partSearches: Readonly<Record<string, Search>> = {
  ...maskSearches,
  ...fastSearches,
  ...pipeSearches,
  ...epollSearches,
  ...fileLockSearches,
  ...terminalSearches,
}
