import { fixedSuite, leftOutSuite } from "./fixed.ts"
import { testFixed } from "./fixed-tests.ts"
await testFixed(fixedSuite, leftOutSuite)
