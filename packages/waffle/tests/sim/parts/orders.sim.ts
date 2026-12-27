import { testFaultInOrders, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { ALSO_IN_ORDERS, ONLY_IN_ORDERS, partSearches, SHORT_LISTS } from "./searches.ts"
import { partSuites } from "./suites.ts"

testFaultsInOrders(ONLY_IN_ORDERS, partSearches, partSuites)
const { mutant, search, property } = ALSO_IN_ORDERS
testFaultInOrders(mutant, search, partSearches[search], property)
for (const name of SHORT_LISTS) testOrders(name, partSearches[name])
