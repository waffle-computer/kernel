/** A runner may write for a member that is over. Until it is gone, what that member has in the memory stays, and nobody takes the
 * runner for a Worker of the kernel, though the numbers of both begin at 1. LAB_CORE=rust or rust-checked. */
import {
  deepStrictEqual as same,
  notStrictEqual as different,
  strictEqual as equal,
} from "node:assert"
import { MemberField } from "../../../kernel/core/memory-groups.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { M, P, PAGE_OWNER, Signal, HOME } from "../../../kernel/tables/layout.ts"
import {
  asleep,
  check,
  everyStop,
  group,
  isChecked,
  isLeftAsleep,
  runnerOf,
  said,
  Side,
} from "./mapping-group-fixture.ts"
import { busy, INITIAL, Turn } from "./mapping-table.ts"
import { OTHER } from "../workers.ts"
import { processWord } from "./memory-groups/table.ts"
import { FIRST, NOW, SECOND } from "./memory-groups/workers.ts"

/** Both members are counted, and the second one has a runner. */
function withRunner(isMapped = false) {
  const members = group(isMapped)
  const { workers, turn, other, words } = members
  equal(turn(Turn.In), INITIAL)
  equal(other.turn(Turn.In), INITIAL)
  const runner = runnerOf(workers, OTHER)
  const [page, agent] = workers.page
  return {
    ...members,
    runner,
    end: (): number => other.calls.end(other.caller, 0, NOW),
    runnerGone: (): void => void equal(page.runner_gone(agent, runner, NOW), 0),
    condemn: (): void => void equal(page.condemn(agent, SECOND, NOW), 0),
    isOver: (): boolean => words[processWord(OTHER, MemberField.LostAt)] !== 0,
  }
}

/** The page is cut short there and calls again. */
function cutRunners(): number {
  const { workers, words, base, calls, caller, counts, end, runnerGone } = withRunner()
  equal(end(), 0)
  same(counts(), [2, 0])
  equal(workers.of(OTHER, P.InTurn), Side.Even)
  const seen = asleep(calls, caller)
  const steps = everyStop(workers, PAGE_OWNER, runnerGone, (step) => {
    if (isLeftAsleep(workers, seen)) throw new Error(`nobody is woken at store ${step}`)
    runnerGone()
    same(counts(), [1, 0], `at store ${step}`)
  })
  runnerGone()
  same(counts(), [1, 0])
  equal(words[base + M.Torn], 0)
  same(said(calls, caller, Step.AGAIN), [Answer.DONE, 0])
  different(workers.of(HOME, P.Wake), seen)
  return steps
}

/** Its mapping stays whole. A living Worker with the number of the runner is in the middle of an exchange, and stays there. */
function mapped(): void {
  const { workers, words, base, counts, runner, end, runnerGone } = withRunner(true)
  equal(runner, FIRST)
  for (const holder of [runner, runner + 1]) {
    const before = workers.save()
    words[busy] = holder
    equal(end(), 0)
    same([words[base + M.Torn], ...counts()], [0, 2, 0])
    const seen = workers.of(HOME, P.Wake)
    runnerGone()
    same([words[base + M.Torn], ...counts()], [0, 1, 0])
    equal(words[busy], holder)
    different(workers.of(HOME, P.Wake), seen)
    workers.restore(before)
    words[busy] = 0
  }
}

/** The runner is gone first. So its process has to end, and gives back what it has when it does. */
function runnerFirst(): void {
  const { workers, words, base, counts, end, runnerGone } = withRunner(true)
  const seen = workers.of(HOME, P.Wake)
  runnerGone()
  different(workers.of(HOME, P.Wake), seen)
  equal(workers.of(OTHER, P.Kill), Signal.KILL)
  same(counts(), [2, 0])
  equal(end(), 0)
  same([words[base + M.Torn], ...counts()], [0, 1, 0])
}

/** Its Worker is lost while it runs. The last of the two who may write takes the 1 back, whoever that is. */
function bothProofs(): void {
  for (const isRunnerFirst of [false, true]) {
    const { workers, words, base, counts, condemn, runnerGone } = withRunner()
    condemn()
    const bury = (): void => {
      workers.repair(SECOND)
      equal(workers.bury(SECOND), 0)
    }
    const [first, last] = isRunnerFirst ? [runnerGone, bury] : [bury, runnerGone]
    same(counts(), [2, 0])
    first()
    same(counts(), [2, 0])
    equal(workers.of(OTHER, P.InTurn), Side.Even)
    last()
    same([words[base + M.Torn], ...counts()], [0, 1, 0])
  }
}

/**
 * The Worker of the member is gone after the end, or in the middle of it, and the page may tell it to stop before it knows. Only a
 * program that still ran leaves its copies torn.
 */
const buriedLater = (isTold: boolean) => (): number => {
  const { workers, words, base, counts, end, condemn, runnerGone, isOver } = withRunner(true)
  let [ran, wasOver] = [0, 0]
  const goOn = (step: number): void => {
    const torn = isOver() ? 0 : 1
    if (torn === 0) wasOver++
    else ran++
    if (isTold) {
      condemn()
      same([words[base + M.Torn], ...counts()], [torn, 2, 0], `told at store ${step}`)
    }
    workers.bury(SECOND)
    equal(isOver(), true)
    same([words[base + M.Torn], ...counts()], [torn, 2, 0], `at store ${step}`)
    runnerGone()
    same([words[base + M.Torn], ...counts()], [torn, 1, 0], `at store ${step}`)
  }
  const steps = everyStop(workers, SECOND, () => void end(), goOn)
  if (isChecked) equal(ran > 0 && wasOver > 0, true)
  equal(end(), 0)
  goOn(steps)
  return steps
}

check({
  mapped,
  runnerFirst,
  bothProofs,
  cutRunners,
  buriedLater: buriedLater(false),
  toldAndBuriedLater: buriedLater(true),
})
