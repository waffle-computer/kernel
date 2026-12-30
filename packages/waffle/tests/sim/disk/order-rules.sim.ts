import { testOrderRules } from "./order-rules-tests.ts"
import { orderSuite, tornSuites } from "./suite.ts"

testOrderRules(orderSuite, tornSuites)
