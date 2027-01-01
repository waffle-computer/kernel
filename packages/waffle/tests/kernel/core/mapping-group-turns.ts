/** A thread says of itself whether it is counted in a turn, so its 1 goes back once, whoever is cut short and wherever. And a first
 * mapping in the memory of a group waits for the last one that may still write there. LAB_CORE=rust or rust-checked. */
import {
  deepStrictEqual as same,
  notStrictEqual as different,
  strictEqual as equal,
} from "node:assert"
import { MemoryMap } from "../../../kernel/tables/regions.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { Errno, M, P, PAGE_OWNER, ProcState, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import {
  asleep,
  check,
  everyStop,
  group,
  isChecked,
  isLeftAsleep,
  said,
  scene,
} from "./mapping-group-fixture.ts"
import {
  actor,
  BIG,
  Busy,
  copy,
  COPY,
  INITIAL,
  makeProcess,
  PART,
  startSibling,
  Turn,
  Side,
  HOME,
  OTHER,
} from "./mapping-table.ts"
import { FIRST, NOW, SECOND } from "./memory-groups/workers.ts"

/** A lender, whose number is free. */
const THIRD = 2

/** In and Out are wrong for a thread that is there already, and then nothing changes. */
function strict(): void {
  const { calls, caller, turn, renew, counts, workers } = scene()
  const refused = (action: number, side: number, ...left: number[]): void => {
    equal(calls.mapping_turn(caller, action, 0), -Errno.INVAL)
    equal(workers.of(HOME, P.InTurn), side)
    same(counts(), left)
  }
  refused(Turn.Out, Side.Out, 0, 0)
  equal(turn(Turn.In), INITIAL)
  refused(Turn.In, Side.Even, 1, 0)
  same(renew(), [INITIAL + 1, INITIAL + 1])
  refused(Turn.In, Side.Odd, 0, 1)
  equal(turn(Turn.Out), INITIAL + 1)
  refused(Turn.Out, Side.Out, 0, 0)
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
  steps += everyStop(workers, FIRST, () => void turn(Turn.Out), agree)
  if (isChecked) equal(before > 0 && after > 0, true)
  return steps
}

/** Where a thread can be when it goes out and in again, and what the other one lets it do. */
const RENEWALS = {
  /** The turn goes on, and Out and In are two counts. */
  moves: (home: Member, other: Member) => {
    equal(home.turn(Turn.In), INITIAL)
    equal(other.turn(Turn.In), INITIAL)
  },
  /** The other one holds the turn, so Out and In are the same count. The undo list has that twice. */
  stays: (home: Member, other: Member) => {
    equal(other.turn(Turn.In), INITIAL)
    same(home.renew(), [INITIAL + 1, INITIAL])
  },
  /** Nobody else is in. */
  alone: (home: Member) => void equal(home.turn(Turn.In), INITIAL),
  /** Its Worker has not heard that it is out. */
  out: (_: Member, other: Member) => void equal(other.turn(Turn.In), INITIAL),
} as const
type Member = Pick<ReturnType<typeof actor>, "turn" | "renew">

/**
 * Out, the sample and In are one change, wherever it is cut short. Then the same call is made once more, both when it was undone
 * and when all of it was there and only its answer was lost.
 */
function cutRenewals(): number {
  let steps = 0
  for (const [name, prepare] of Object.entries(RENEWALS)) {
    const { workers, words, base, counts, other, ...home } = group()
    prepare(home, other)
    const state = (): readonly number[] =>
      counts().concat(workers.of(HOME, P.InTurn), words[base + M.Turn]!)
    const before = workers.save()
    const from = state()
    const first = home.renew()
    const to = state()
    const second = home.renew()
    const [undone, done] = [`${from}`, `${to}`]
    workers.restore(before)
    const found = new Set<string>()
    steps += everyStop(
      workers,
      FIRST,
      () => void home.renew(),
      (step) => {
        const now = `${state()}`
        const where = `${name}, at store ${step}: ${now}`
        equal(now === undone || now === done, true, where)
        found.add(now)
        if (undone === done) return same(home.renew(), first, where)
        same(home.renew(), now === undone ? first : second, where)
        if (now === undone) equal(`${state()}`, done, where)
      },
    )
    if (isChecked) same(found, new Set([undone, done]))
  }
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
  equal(other.turn(Turn.Out), INITIAL)
  return steps
}

/** The last Worker that may write is gone. If the page is cut short, the gate is never open for somebody who sleeps on. */
function cutBurial(): number {
  const { workers, words, base, calls, caller, turn, counts, other } = group()
  equal(turn(Turn.In), INITIAL)
  equal(other.turn(Turn.In), INITIAL)
  same(said(workers, calls, caller), [-Errno.AGAIN, 0])
  same(said(workers, calls, caller, Step.AGAIN), [Answer.DONE, 0])
  const [page, agent] = workers.page
  equal(page.condemn(agent, SECOND, NOW), 0)
  same(counts(), [2, 0])
  equal(words[base + M.Torn], 0)
  const seen = asleep(workers, calls, caller)
  equal(workers.of(HOME, P.Wake), seen)
  // A wake for something else opens nothing.
  same(said(workers, calls, caller, Step.AGAIN), [Answer.NOT_YET, seen])
  workers.repair(SECOND)
  const act = (): void => void page.bury(agent, SECOND, NOW)
  const steps = everyStop(workers, PAGE_OWNER, act, (step) => {
    if (isLeftAsleep(workers, seen)) throw new Error(`nobody is woken at store ${step}`)
    act()
    same(counts(), [1, 0], `at store ${step}`)
    equal(words[base + M.Lost], 0)
  })
  act()
  same(counts(), [1, 0])
  same(said(workers, calls, caller, Step.AGAIN), [Answer.DONE, 0])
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
  let steps = everyStop(workers, PAGE_OWNER, () => void page.condemn(agent, SECOND, NOW), isWhole)
  const bury = (): void => void page.bury(agent, SECOND, NOW)
  steps += everyStop(workers, PAGE_OWNER, bury, (step) => {
    isWhole(step)
    bury()
    equal(words[base + M.Torn], 1, `at store ${step}`)
  })
  bury()
  equal(words[base + M.Torn], 1)
  same(said(workers, calls, caller), [-Errno.INTR, 0])
  return steps
}

/** A further thread that ends takes back its own 1, and the first one's stays. */
function siblings(): void {
  const { workers, memory, turn, renew, counts } = scene()
  const sibling = startSibling(workers, memory)
  equal(turn(Turn.In), INITIAL)
  equal(sibling.turn(Turn.In), INITIAL)
  equal(sibling.calls.end(sibling.caller, THREAD_OVER, NOW), 0)
  same(counts(), [1, 0])
  equal(workers.of(HOME, P.State), ProcState.Running)
  same(renew(), [INITIAL + 1, INITIAL + 1])
  equal(turn(Turn.Out), INITIAL + 1)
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
  same(sibling.renew(), [INITIAL + 1, INITIAL + 1])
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
  equal(third.turn(Turn.Out), INITIAL)
  equal(third.turn(Turn.In), INITIAL)
  equal(third.calls.release_memory(third.caller), 0)
  equal(workers.of(THIRD, P.InTurn), Side.Out)
  same(counts(), [0, 0])
}

/** Only for a member of a group a note can be of the turn before, when each has one thread. */
function lags(): void {
  for (const [{ workers, words, calls, caller, renew }, behind] of [
    [scene(true), 0],
    [group(true), 1],
  ] as const) {
    equal(workers.of(HOME, P.Threads), 0)
    equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
    const [, since] = renew()
    equal(calls.mapping_exchange(caller, COPY, BIG, since, 1), 0)
    equal(words[copy + MemoryMap.Brought], since - behind)
    equal(calls.mapping_busy(caller, PART, Busy.Release), 0)
  }
}

check({
  strict,
  siblings,
  leavesFirst,
  moves,
  lags,
  cutTurns,
  cutRenewals,
  cutEnds,
  cutBurial,
  cutLoss,
})
