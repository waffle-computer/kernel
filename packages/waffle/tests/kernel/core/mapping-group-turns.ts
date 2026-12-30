/** A thread says of itself whether it is counted in a turn, so its 1 goes back once, whoever is cut short and wherever. And a first
 * mapping in the memory of a group waits for the last one that may still write there. LAB_CORE=rust or rust-checked. */
import {
  deepStrictEqual as same,
  notStrictEqual as different,
  strictEqual as equal,
} from "node:assert"
import { MemoryMap } from "../../../kernel/core/regions.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { Errno, M, P, PAGE_OWNER, ProcState, THREAD_OVER } from "../core.ts"
import { asleep, check, everyStop, group, isChecked, said, scene, Side } from "./mapping-group-fixture.ts"
import {
  actor,
  BIG,
  Busy,
  copy,
  COPY,
  HOME,
  INITIAL,
  makeProcess,
  OTHER,
  PART,
  startSibling,
  Turn,
} from "./mapping-table.ts"
import { FIRST, NOW, SECOND } from "./memory-groups/workers.ts"

/** A lender, whose number is free. */
const THIRD = 2

/** Every call is wrong here, and none of them changes who is counted. */
function strict(): void {
  const { calls, caller, turn, counts, workers } = scene()
  const refused = (action: number, value: number, side: number, ...left: number[]): void => {
    equal(calls.mapping_turn(caller, action, value), -Errno.INVAL)
    equal(workers.of(HOME, P.InTurn), side)
    same(counts(), left)
  }
  refused(Turn.Out, INITIAL, Side.Out, 0, 0)
  equal(turn(Turn.In), INITIAL)
  refused(Turn.In, 0, Side.Even, 1, 0)
  refused(Turn.Out, INITIAL + 1, Side.Even, 1, 0)
  refused(Turn.Out, INITIAL - 1, Side.Even, 1, 0)
  equal(turn(Turn.Since), INITIAL)
  equal(turn(Turn.Out, INITIAL), INITIAL + 1)
  equal(turn(Turn.In), INITIAL + 1)
  refused(Turn.Out, INITIAL, Side.Odd, 0, 1)
  equal(turn(Turn.Out, INITIAL + 1), INITIAL + 1)
  same([workers.of(HOME, P.InTurn), ...counts()], [Side.Out, 0, 0])
}

/** The other member is counted too, so a 1 that goes back twice is seen. */
function cutTurns(): number {
  const { workers, turn, counts, other } = group()
  equal(other.turn(Turn.In), INITIAL)
  let [before, after] = [0, 0]
  const agree = (step: number): void => {
    const isIn = workers.of(HOME, P.InTurn) === Side.Even
    same(counts(), [isIn ? 2 : 1, 0], `at store ${step}`)
    if (isIn) after++
    else before++
  }
  let steps = everyStop(workers, FIRST, () => void turn(Turn.In), agree)
  equal(turn(Turn.In), INITIAL)
  steps += everyStop(workers, FIRST, () => void turn(Turn.Out, INITIAL), agree)
  if (isChecked) equal(before > 0 && after > 0, true)
  return steps
}

/** An end is cut short anywhere, and whoever clears up after the Worker goes on. The other one's 1 stays. */
function cutEnds(): number {
  const { workers, calls, caller, turn, counts, other } = group()
  equal(other.turn(Turn.In), INITIAL)
  equal(turn(Turn.In), INITIAL)
  const goOn = (step: number): void => {
    workers.bury(FIRST)
    same(counts(), [1, 0], `at store ${step}`)
    equal(workers.of(OTHER, P.InTurn), Side.Even)
  }
  const act = (): void => void calls.end(caller, 0, NOW)
  const steps = everyStop(workers, FIRST, act, goOn)
  act()
  same(counts(), [1, 0])
  equal(other.turn(Turn.Out, INITIAL), INITIAL)
  return steps
}

/** The last Worker that may write is gone. If the page is cut short, the gate is never open for somebody who sleeps on. */
function cutBurial(): number {
  const { workers, words, base, calls, caller, turn, counts, other } = group()
  equal(turn(Turn.In), INITIAL)
  equal(other.turn(Turn.In), INITIAL)
  same(said(calls, caller), [-Errno.AGAIN, 0])
  same(said(calls, caller, Step.AGAIN), [Answer.DONE, 0])
  const [page, agent] = workers.page
  equal(page.condemn(agent, SECOND, NOW), 0)
  same(counts(), [2, 0])
  equal(words[base + M.Torn], 0)
  const seen = asleep(calls, caller)
  equal(workers.of(HOME, P.Wake), seen)
  // A wake for something else opens nothing.
  same(said(calls, caller, Step.AGAIN), [Answer.NOT_YET, seen])
  workers.repair(SECOND)
  const act = (): void => void page.bury(agent, SECOND, NOW)
  const steps = everyStop(workers, PAGE_OWNER, act, (step) => {
    const isOpen = said(calls, caller, Step.AGAIN)[0] === Answer.DONE
    if (isOpen) different(workers.of(HOME, P.Wake), seen, `nobody is woken at store ${step}`)
    act()
    same(counts(), [1, 0], `at store ${step}`)
    equal(words[base + M.Lost], 0)
  })
  act()
  same(counts(), [1, 0])
  same(said(calls, caller, Step.AGAIN), [Answer.DONE, 0])
  different(workers.of(HOME, P.Wake), seen)
  return steps
}

/** A member is lost by itself while the memory has a mapping. No commit says so without saying that the copy is torn. */
function cutLoss(): number {
  const { workers, words, base, calls, caller } = group(true)
  const [page, agent] = workers.page
  const isWhole = (step: number): void => {
    if (words[base + M.Lost] !== 0) equal(words[base + M.Torn], 1, `at store ${step}`)
  }
  let steps = everyStop(
    workers,
    PAGE_OWNER,
    () => void page.condemn(agent, SECOND, NOW),
    isWhole,
  )
  const bury = (): void => void page.bury(agent, SECOND, NOW)
  steps += everyStop(workers, PAGE_OWNER, bury, (step) => {
    isWhole(step)
    bury()
    equal(words[base + M.Torn], 1, `at store ${step}`)
  })
  bury()
  equal(words[base + M.Torn], 1)
  same(said(calls, caller), [-Errno.INTR, 0])
  return steps
}

/** A further thread that ends takes back its own 1, and the first one's stays. */
function siblings(): void {
  const { workers, memory, turn, counts } = scene()
  const sibling = startSibling(workers, memory)
  equal(turn(Turn.In), INITIAL)
  equal(sibling.turn(Turn.In), INITIAL)
  equal(sibling.calls.end(sibling.caller, THREAD_OVER, NOW), 0)
  same(counts(), [1, 0])
  equal(workers.of(HOME, P.State), ProcState.Running)
  equal(turn(Turn.Since), INITIAL)
  equal(turn(Turn.Out, INITIAL), INITIAL)
  same(counts(), [0, 0])
}

/** The first thread can leave before the others, which still have to see their turns go on. */
function leavesFirst(): void {
  const { workers, memory, calls, caller, turn, counts } = scene()
  const sibling = startSibling(workers, memory)
  equal(turn(Turn.In), INITIAL)
  equal(calls.end(caller, THREAD_OVER, NOW), 0)
  equal(workers.of(HOME, P.State), ProcState.Running)
  equal(workers.of(HOME, P.InTurn), Side.Out)
  same(counts(), [0, 0])
  equal(sibling.turn(Turn.Since), INITIAL + 1)
}

/** What the thread says of itself goes with the memory, and it is out in the next one. */
function moves(): void {
  const { workers, calls, caller, turn, counts, memory } = scene()
  makeProcess(workers, THIRD, FIRST)
  const third = actor(workers, THIRD, FIRST)
  equal(turn(Turn.In), INITIAL)
  equal(calls.pass_memory(caller, THIRD), 0)
  equal(workers.of(THIRD, P.Memory), memory + 1)
  same([workers.of(HOME, P.InTurn), workers.of(THIRD, P.InTurn)], [Side.Out, Side.Even])
  same(counts(), [1, 0])
  equal(third.turn(Turn.Out, INITIAL), INITIAL)
  equal(third.turn(Turn.In), INITIAL)
  equal(third.calls.release_memory(third.caller), 0)
  equal(workers.of(THIRD, P.InTurn), Side.Out)
  same(counts(), [0, 0])
}

/** Only for a member of a group a note can be of the turn before, when each has one thread. */
function lags(): void {
  for (const [{ workers, words, calls, caller, turn }, behind] of [
    [scene(true), 0],
    [group(true), 1],
  ] as const) {
    equal(workers.of(HOME, P.Threads), 0)
    equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
    const since = turn(Turn.Since)
    equal(calls.mapping_exchange(caller, COPY, BIG, since, 1), 0)
    equal(words[copy + MemoryMap.Brought], since - behind)
    equal(calls.mapping_busy(caller, PART, Busy.Release), 0)
  }
}

check({ strict, siblings, leavesFirst, moves, lags, cutTurns, cutEnds, cutBurial, cutLoss })
