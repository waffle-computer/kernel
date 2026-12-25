import { testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { epollSearches } from "./epoll/orders.ts"
import { fastSearches } from "./fast/orders.ts"
import { fileLockSearches } from "./file-locks/orders.ts"
import { maskSearches } from "./mask/orders.ts"
import { pipeSearches } from "./pipe/orders.ts"
import { partSuites } from "./suites.ts"

const SEEDS = 500

for (const suite of partSuites) {
  testSeeds(suite, SEEDS)
  testFaults(suite)
}
const searches = {
  ...maskSearches,
  ...pipeSearches,
  ...epollSearches,
  ...fastSearches,
  ...fileLockSearches,
}
for (const [name, search] of Object.entries(searches)) testOrders(name, search)
