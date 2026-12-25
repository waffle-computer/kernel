import { faultsForSeeds } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { ONLY_IN_ORDERS } from "./searches.ts"
import { partSuites } from "./suites.ts"

/** So many that a change of the kernel, which gives every seed another run, still leaves some for each rare state. */
const SEEDS = 500

for (const suite of partSuites) {
  testSeeds(suite, SEEDS)
  testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS))
}
