import { testSeeds } from "../seed-tests.ts"
import { orderInRust, tornInRust } from "./disk-suites.ts"

/** As for the core in TypeScript. The planted faults of these suites are all around the core, so that one alone has them. */
const [ORDER_SEEDS, TORN_SEEDS] = [30, 60] as const
testSeeds(orderInRust, ORDER_SEEDS)
for (const suite of tornInRust) testSeeds(suite, TORN_SEEDS)
