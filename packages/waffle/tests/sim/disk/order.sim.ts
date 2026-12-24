import { expect, test } from "bun:test"
import { prepareSubject, runSeed } from "../engine.ts"
import { Known } from "./known.ts"
import { HANG_MS, testSeeds } from "./seed-tests.ts"
import { orderSuite } from "./suite.ts"

const SEEDS = 30
testSeeds(orderSuite, SEEDS)

/** Three commits after a gap, one more after the next gap, and a file without a name. Take another seed when this has moved. */
const TWO_GAPS = 16n

// When this is not reached any more, it is repaired. Then take it out of `known.ts`.
test(
  "a rescue after two gaps gives lost+found the place of another name, which is known",
  async () => {
    const { violation, coverage } = await runSeed(await prepareSubject(orderSuite), TWO_GAPS)
    expect(violation).toBeUndefined()
    expect(coverage.sometimes[Known.RESCUED_NAME_TAKEN]).toBeGreaterThan(0)
  },
  HANG_MS,
)
