import { testFaults, testSeeds } from "../seed-tests.ts"
import { orderInRust, tornInRust } from "./disk-suites.ts"

/** As for the core in TypeScript. The order and torn-record faults are planted in the same store. */
const [ORDER_SEEDS, TORN_SEEDS] = [30, 60] as const
testSeeds(orderInRust, ORDER_SEEDS)
testFaults(orderInRust)
testFaults(tornInRust[0], ["own-record-counts-as-a-strange-one"])
for (const suite of tornInRust) testSeeds(suite, TORN_SEEDS)
