import { expect, test } from "bun:test"
import { prepareSubject, runCase, type RunReport } from "../../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../../seed-tests.ts"
import { TurnCheck, TurnWitness } from "./checks.ts"
import { rootSuite } from "./roots.ts"
import {
  Leaves,
  Mishap,
  type MishapPlan,
  PATHS,
  TabAct,
  type TabStep,
  type TabTurn,
  type TurnsInput,
} from "./turns-input.ts"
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

const CALM: MishapPlan = { what: Mishap.NONE, after: 0, times: 1, isRootOnly: true }
const step = (act: TabAct, mishap = CALM): TabStep => ({
  act,
  mishap,
  path: PATHS[0],
  value: 1,
  steps: 0,
  opensAgain: false,
})
const turn = (...steps: readonly TabStep[]): TabTurn => ({
  tab: 0,
  steps,
  leaves: Leaves.NOT,
  isCut: false,
})
/** The first record of a new volume is whole. The file ends in the second one, so nothing is saved. Then the tab comes back twice. */
const secondRecordTorn: TurnsInput = {
  isForgetful: false,
  isGrowing: false,
  hasLateThrows: false,
  isYoung: true,
  turns: [
    turn(step(TabAct.MAKE_ROOM), step(TabAct.WRITE, { ...CALM, what: Mishap.ENDS })),
    turn(),
    turn(),
  ],
}
/** The disk is asked first which kind of end it is. Then only one byte of the record arrives, which is less than the name at its front. */
const [LIKELY_END, ONE_BYTE] = [0, 1] as const
async function tornAfterOneByte(fault?: string): Promise<RunReport> {
  const answers = [LIKELY_END, ONE_BYTE]
  return runCase(await prepareSubject(young, fault), {
    seed: 0n,
    input: secondRecordTorn,
    decisions: { pick: () => answers.shift() ?? 0 },
  })
}
test(
  "a new volume with a whole root record is never excused",
  async () => {
    const { violation, coverage } = await tornAfterOneByte()
    expect(violation).toBeUndefined()
    expect(Object.keys(coverage.sometimes)).toContain(TurnWitness.TORN_ROOT)
    const broken = await tornAfterOneByte("torn-name-hides-the-first-record")
    expect(broken.violation?.property).toBe(TurnCheck.OPENS)
  },
  HANG_MS,
)
