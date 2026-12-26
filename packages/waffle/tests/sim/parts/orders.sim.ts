import { testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { ONLY_IN_ORDERS, partSearches, SHORT_LISTS } from "./searches.ts"
import { partSuites } from "./suites.ts"

testFaultsInOrders(ONLY_IN_ORDERS, partSearches, partSuites)
for (const name of SHORT_LISTS) testOrders(name, partSearches[name])
