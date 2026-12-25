import { ordersOf, type Part, seedsOf } from "../long-run.ts"
import { partSearches } from "./searches.ts"
import { partSuites } from "./suites.ts"

const SEEDS = 50_000

export const partParts: readonly Part[] = [ordersOf("the parts", partSearches)].concat(
  partSuites.map((suite) => seedsOf(suite, SEEDS)),
)
