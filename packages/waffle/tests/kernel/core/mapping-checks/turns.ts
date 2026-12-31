/** Stops of `mapping_turn` and `mapping_busy`. */
import { strict as assert } from "node:assert"
import { MemoryPart } from "../../../../kernel/core/regions.ts"
import { Busy, Turn } from "../../../../kernel/shared-memory/calls.ts"
import { Errno, M, PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { FREE } from "../mapping-fixture.ts"
import { Between, type Check, eitherWay } from "./harness.ts"
import { ALREADY, type By, HOLDER, Mapped } from "./scene.ts"
import { AS_BEFORE, type State } from "./states.ts"

const NOTES = 77 * 65536
const PAGE_HOLDS = PAGE_OWNER + 1

function turn({ calls, caller }: By, action: Turn, value = 0): number {
  assert.equal(calls.call("mapping_turn", caller, action, value), 0)
  return Number(calls.first())
}
export function busy({ part }: Mapped, { calls, caller }: By, action: Busy): number {
  return calls.call("mapping_busy", caller, part, action)
}
/** A caller that doesn't know whether its call was over gives back what it may have. */
export function release(m: Mapped, by: By): void {
  eitherWay(busy(m, by, Busy.Release), ALREADY.FREE)
  assert.equal(m.busy, FREE)
}
/** It has it surely. */
export function giveBack(m: Mapped, by: By): void {
  assert.equal(busy(m, by, Busy.Release), 0)
}
/** The row of the thread says where it is, so the call needs no number. */
function leaveTurn(m: Mapped, { calls, caller }: By, others = 0): void {
  eitherWay(calls.call("mapping_turn", caller, Turn.Out, 0), ALREADY.LEFT)
  assert.equal(m.inMemory(M.In) + m.inMemory(M.InNext), others)
}
/** Out, a sample, and in again. The thread is in the turn that it hears, and the sample says since when nobody is behind. */
function renews(m: Mapped, by: By, behind = 0): void {
  const before = m.inMemory(M.Turn)
  assert.equal(by.calls.call("mapping_turn", by.caller, Turn.Renew, 0), 0)
  const entered = m.inMemory(M.Turn)
  assert.deepEqual(by.calls.turns(), { entered, since: entered - behind })
  // With somebody in the older turn a second call can't begin another one.
  if (behind === 0) assert.equal(entered, before + 1)
}
/** What a stop can find of it: out of the old turn, with the next one begun, and in that. */
const renewed = (m: Mapped, wasIn: boolean): readonly State[] => {
  const turn = m.inMemory(M.Turn)
  const next = turn + 1
  const begun = [m.wordInMemory(M.Turn), next] as const
  const out = wasIn ? m.inTurn(turn, false) : []
  const states = [
    { name: "with the next turn begun", words: [begun, ...out] },
    { name: "in the next turn", words: [begun, ...out.slice(0, 1), ...m.inTurn(next, true)] },
  ]
  return wasIn ? [{ name: "out of the old turn", words: out }, ...states] : states
}

export const turns: Readonly<Record<string, Check>> = {
  "enter a turn": {
    prepare: (h) => new Mapped(h),
    between: Between.STEPS,
    states: (m) => [{ name: "in the turn", words: m.inTurn(m.inMemory(M.Turn), true) }],
    call: (m, by) => assert.equal(turn(by, Turn.In), m.inMemory(M.Turn)),
    again: (m, by) => {
      const now = m.inMemory(M.Turn)
      leaveTurn(m, by)
      assert.equal(turn(by, Turn.In), now)
      assert.equal(m.inMemory(M.In) + m.inMemory(M.InNext), 1)
      leaveTurn(m, by)
    },
  },
  "leave a turn": {
    prepare: (h) => new Mapped(h).entered(),
    between: Between.STEPS,
    states: (m) => [{ name: "out of the turn", words: m.inTurn(m.inMemory(M.Turn), false) }],
    call: (m, by) => assert.equal(turn(by, Turn.Out), m.inMemory(M.Turn)),
    again: leaveTurn,
  },
  "begin the next turn from outside": {
    prepare: (h) => new Mapped(h),
    between: Between.STEPS,
    states: (m) => renewed(m, false),
    call: renews,
    again: (m, by) => {
      renews(m, by)
      leaveTurn(m, by)
    },
  },
  "go on from one turn to the next": {
    prepare: (h) => new Mapped(h).entered(),
    between: Between.STEPS,
    states: (m) => renewed(m, true),
    call: renews,
    again: (m, by) => {
      renews(m, by)
      leaveTurn(m, by)
    },
  },
  "begin the next turn while another thread is in the last one": {
    prepare: (h) => new Mapped(h).siblingEntered(),
    between: Between.STEPS,
    states: (m) => renewed(m, false),
    call: (m, by) => renews(m, by, 1),
    again: (m, by) => {
      renews(m, by, 1)
      leaveTurn(m, by, 1)
    },
  },
  "say where the store notes are": {
    prepare: (h) => new Mapped(h),
    between: Between.NOTHING,
    call: (m, by) => {
      turn(by, Turn.Start, NOTES)
      assert.equal(m.inMemory(M.Notes), NOTES)
    },
    again: (m, by) => {
      turn(by, Turn.Start, NOTES)
      assert.equal(m.inMemory(M.Notes), NOTES)
    },
  },
  // First nobody may trust the copies, and that stays. Then others may have the part.
  "give a torn memory up": {
    prepare: (h) => new Mapped(h).running().held(),
    between: Between.STEPS,
    states: (m) => {
      const torn = [m.wordInMemory(M.Torn), 1] as const
      return [
        { name: "torn", words: [torn] },
        {
          name: "torn, and the part free",
          words: [torn, [m.wordOf(MemoryPart.Busy), FREE]],
        },
      ]
    },
    call: (m, by) => {
      turn(by, Turn.Torn)
      assert.equal(m.inMemory(M.Torn), 1)
      assert.equal(m.busy, FREE)
    },
    again: (m, by) => {
      turn(by, Turn.Torn)
      assert.equal(m.inMemory(M.Torn), 1)
      assert.equal(m.busy, FREE)
      const { calls, caller } = by
      assert.equal(calls.call("mapping_turn", caller, Turn.Renew, 0), -Errno.INTR)
      assert.equal(busy(m, by, Busy.Take), -Errno.INTR)
    },
  },
}

export const holders: Readonly<Record<string, Check>> = {
  "take a part": {
    prepare: (h) => new Mapped(h).full(),
    between: Between.NOTHING,
    call: (m, by) => {
      assert.equal(busy(m, by, Busy.Take), 0)
      assert.equal(m.busy, HOLDER)
    },
    again: (m, by) => {
      release(m, by)
      assert.equal(busy(m, by, Busy.Take), 0)
      assert.equal(m.busy, HOLDER)
      giveBack(m, by)
    },
  },
  // It has the part for a moment, until it knows better.
  "take a part for a torn memory": {
    prepare: (h) => {
      const m = new Mapped(h).running()
      const { calls, caller } = m.file.program
      assert.equal(calls.call("mapping_turn", caller, Turn.Torn, 0), 0)
      return m
    },
    between: Between.STEPS,
    states: (m) => [
      { name: "with the part held", words: [[m.wordOf(MemoryPart.Busy), HOLDER]] },
      AS_BEFORE,
    ],
    call: (m, by) => {
      assert.equal(busy(m, by, Busy.Take), -Errno.INTR)
      assert.equal(m.busy, FREE)
    },
    again: (m, by) => {
      release(m, by)
      assert.equal(busy(m, by, Busy.Take), -Errno.INTR)
      assert.equal(m.busy, FREE)
    },
  },
  "take a part that the page has": {
    prepare: (h) => {
      const m = new Mapped(h).full()
      m.file.busy(Busy.Take, m.file.page)
      return m
    },
    between: Between.READS,
    call: (m, by) => {
      assert.equal(busy(m, by, Busy.Take), PAGE_HOLDS)
      assert.equal(m.busy, PAGE_HOLDS)
    },
    again: (m, by) => {
      assert.equal(busy(m, by, Busy.Take), PAGE_HOLDS)
      m.file.busy(Busy.Release, m.file.page)
      assert.equal(busy(m, by, Busy.Take), 0)
      giveBack(m, by)
    },
  },
  "give a part back": {
    prepare: (h) => new Mapped(h).full().held(),
    between: Between.NOTHING,
    call: (m, by) => {
      m.sleepUntilFree()
      giveBack(m, by)
      assert.equal(m.sleepers, 0, "nobody was woken")
      assert.equal(m.busy, FREE)
    },
    again: (m, by) => {
      release(m, by)
      assert.equal(busy(m, by, Busy.Take), 0)
      giveBack(m, by)
    },
    buried: (m) => assert.equal(m.sleepers, 0, "nobody was woken"),
  },
  "look whether a part is held": {
    prepare: (h) => new Mapped(h).full().held(),
    between: Between.READS,
    call: (m, by) => assert.equal(busy(m, by, Busy.Check), 0),
    again: (m, by) => {
      assert.equal(busy(m, by, Busy.Check), 0)
      giveBack(m, by)
    },
  },
}
