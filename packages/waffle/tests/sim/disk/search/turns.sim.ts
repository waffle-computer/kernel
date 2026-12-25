import { expect, test } from "bun:test"
import { prepareSubject, runSeed } from "../../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../../seed-tests.ts"
import { TurnCheck } from "./checks.ts"
import { rootSuite } from "./roots.ts"
import { turnSuites } from "./turns.ts"

const SEEDS = 100
const [turns, late, young] = turnSuites

testSeeds(turns, SEEDS)
testSeeds(late, SEEDS)
testSeeds(young, SEEDS)
testFaults(turns, [
  "reader-writes-its-mark",
  "mark-kept-after-opening",
  "own-record-counts-as-a-strange-one",
])
testFaults(late, ["sync-without-a-mark"])
testSeeds(rootSuite, SEEDS)
testFaults(rootSuite)

/** With the fault, the first mount that refuses the volume finds a whole record, and nothing was saved. Most others have saved something. */
const REFUSED_WITH_RECORD = 3n
test(
  "a new volume with a whole root record is never excused",
  async () => {
    const broken = await prepareSubject(young, "torn-name-hides-the-first-record")
    const { violation } = await runSeed(broken, REFUSED_WITH_RECORD)
    expect(violation?.property).toBe(TurnCheck.OPENS)
  },
  HANG_MS,
)
