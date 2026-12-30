import { testOrder } from "./order-tests.ts"
import { orderSuite } from "./suite.ts"
import { testSeeds } from "../seed-tests.ts"

testSeeds(orderSuite, 30)

testOrder(orderSuite)
