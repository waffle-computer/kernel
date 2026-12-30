import { testFixed } from "../disk/search/fixed-tests.ts"
import { fixedInRust, leftOutInRust } from "./search-suites.ts"

await testFixed(fixedInRust, leftOutInRust)
