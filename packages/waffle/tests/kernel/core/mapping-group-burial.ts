/**
 * The page is cut short before any store while it ends a lost member, and calls once more. Then nothing of the member is left but what
 * its runner may still write to, and no first mapping comes before that runner is gone. LAB_CORE=rust or rust-checked.
 */
import {
  deepStrictEqual as same,
  notStrictEqual as different,
  strictEqual as equal,
} from "node:assert"
import { GroupRow, MemberField } from "../../../kernel/core/memory-groups.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { MemoryState, Errno, M, P, PAGE_OWNER, ProcState } from "../../../kernel/tables/layout.ts"
import { check, everyStop, group, runnerOf, said } from "./mapping-group-fixture.ts"
import { INITIAL, Turn, Side, HOME, OTHER } from "./mapping-table.ts"
import { processWord, rowAt } from "./memory-groups/table.ts"
import { FIRST, NOW, SECOND } from "./memory-groups/workers.ts"

/** Both members are counted in the same turn. */
function lostMember(isMapped: boolean, hasRunner: boolean) {
  const members = group(isMapped)
  const { workers, words, base, memory, calls, caller, turn, renew, counts, other } = members
  equal(turn(Turn.In), INITIAL)
  equal(other.turn(Turn.In), INITIAL)
  const runner = hasRunner ? runnerOf(workers, OTHER) : undefined
  const [page, agent] = workers.page
  const living = (): number => rowAt(words, memory).words[GroupRow.Members]!
  const wait = (): readonly [number, number] => said(workers, calls, caller, Step.AGAIN)

  /** The Worker is gone, and only the runner of the member may be left. */
  const isBuried = (): void => {
    different(workers.of(OTHER, P.State), ProcState.Running)
    equal(workers.of(OTHER, P.HeldBy), 0)
    equal(living(), 1)
    equal(words[base + M.Lost], 0)
    equal(words[base + M.Torn], Number(isMapped))
    const isLeft = runner !== undefined
    equal(words[processWord(OTHER, MemberField.LostAt)] !== 0, isLeft)
    equal(workers.of(OTHER, P.Memory), isLeft ? memory + 1 : 0)
    equal(workers.of(OTHER, P.InTurn), isLeft ? Side.Even : Side.Out)
    same(counts(), [isLeft ? 2 : 1, 0])
    if (isLeft && !isMapped) equal(wait()[0], Answer.NOT_YET)
  }
  /** Nobody may write for the member any more. The other one has slept since the page was cut short, if it had to wait then. */
  const isGone = ([answer, seen]: readonly [number, number]): void => {
    equal(workers.of(OTHER, P.Memory), 0)
    equal(workers.of(OTHER, P.InTurn), Side.Out)
    equal(living(), 1)
    same(counts(), [1, 0])
    if (isMapped) same(wait(), [-Errno.INTR, 0])
    else {
      same(wait(), [Answer.DONE, 0])
      if (answer === Answer.NOT_YET) different(workers.of(HOME, P.Wake), seen)
      turn(Turn.Out)
      const [entered] = renew()
      same(renew(), [entered + 1, entered + 1])
    }
    // The next stop begins with the same mappings, which `save` doesn't keep.
    const kept = words.slice()
    equal(calls.end(caller, 0, NOW), 0)
    equal(workers.stateOf(memory), MemoryState.Free)
    words.set(kept)
  }
  return {
    workers,
    wait,
    isBuried,
    isGone,
    /** That ends the member at once, unless it could be in the middle of a copy. */
    condemn: (): void => {
      equal(page.condemn(agent, SECOND, NOW), 0)
      equal(workers.of(OTHER, P.State) === ProcState.Running, isMapped)
    },
    bury: (): void => void equal(page.bury(agent, SECOND, NOW), 0),
    runnerGone: (): void => {
      if (runner !== undefined) equal(page.runner_gone(agent, runner, NOW), 0)
    },
  }
}
type Known = ReturnType<typeof lostMember>
interface Way {
  readonly before?: "condemn"
  readonly cut: "condemn" | "bury"
  readonly again: readonly ("condemn" | "bury")[]
}

/** With and without a mapping, which puts off the end of a member until it is buried, and with and without a runner. */
const MEMBERS = [false, true].flatMap((isMapped) => [
  { isMapped, hasRunner: false, isRunnerFirst: false },
  { isMapped, hasRunner: true, isRunnerFirst: false },
  { isMapped, hasRunner: true, isRunnerFirst: true },
])
/** Another page takes over, or this one goes on after a call that was cut off. */
const CASES = [false, true].flatMap((goesOn) => MEMBERS.map((one) => ({ ...one, goesOn })))
function cutCase({ before, cut, again }: Way, one: (typeof CASES)[number]): number {
  const known = lostMember(one.isMapped, one.hasRunner)
  if (before) known[before]()
  const after = (step: number): void => {
    try {
      goOn(known, again, one.isRunnerFirst)
    } catch (error) {
      throw new Error(`${JSON.stringify(one)}, stopped at ${step}: ${String(error)}`)
    }
  }
  const { workers } = known
  const repair = (): void => (one.goesOn ? workers.abandon() : workers.repair(PAGE_OWNER))
  const steps = everyStop(workers, PAGE_OWNER, known[cut], after, repair)
  known[cut]()
  after(steps)
  return steps
}
const cutShort = (way: Way) => (): number =>
  CASES.reduce((steps, one) => steps + cutCase(way, one), 0)
function goOn(known: Known, again: Way["again"], isRunnerFirst: boolean): void {
  const asleep = known.wait()
  if (isRunnerFirst) known.runnerGone()
  for (const call of again) known[call]()
  if (!isRunnerFirst) {
    known.isBuried()
    known.runnerGone()
  }
  known.isGone(asleep)
}

/**
 * A member is lost in the middle of its own end, and the Worker of the other one is given up before the page has buried the first.
 * After both burials nothing is left of either.
 */
function twoAreLost(isMapped: boolean): number {
  const { workers, words, base, memory, turn, other, counts } = group(isMapped)
  equal(turn(Turn.In), INITIAL)
  equal(other.turn(Turn.In), INITIAL)
  const [page, agent] = workers.page
  const goOn = (): void => {
    // The next stop begins with the same mappings, which `save` doesn't keep.
    const kept = words.slice()
    equal(page.condemn(agent, FIRST, NOW), 0)
    equal(page.bury(agent, SECOND, NOW), 0)
    workers.repair(FIRST)
    equal(page.bury(agent, FIRST, NOW), 0)
    for (const slot of [HOME, OTHER]) {
      different(workers.of(slot, P.State), ProcState.Running)
      equal(workers.of(slot, P.Memory), 0)
      equal(workers.of(slot, P.InTurn), Side.Out)
    }
    same(counts(), [0, 0])
    equal(words[base + M.Lost], 0)
    equal(workers.stateOf(memory), MemoryState.Free)
    words.set(kept)
  }
  const end = (): void => void other.calls.end(other.caller, 0, NOW)
  return everyStop(workers, SECOND, end, goOn)
}

check({
  twoAreLost: () => twoAreLost(false) + twoAreLost(true),
  nobodyToldIt: cutShort({ cut: "bury", again: ["bury"] }),
  wasTold: cutShort({ before: "condemn", cut: "bury", again: ["bury"] }),
  toldOnceMore: cutShort({ cut: "condemn", again: ["condemn", "bury"] }),
  stoppedMeanwhile: cutShort({ cut: "condemn", again: ["bury"] }),
})
