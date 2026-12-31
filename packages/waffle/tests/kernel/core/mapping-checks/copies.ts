/** Stops of `mapping_exchange` and `mapping_split`, which change the copies that memories have of a part. */
import { strict as assert } from "node:assert"
import { MemoryMap } from "../../../../kernel/tables/regions.ts"
import { Errno, M, P, Signal } from "../../../../kernel/tables/layout.ts"
import { Between, type Check, eitherWay } from "./harness.ts"
import { apart, crowded, mappedTwice } from "./lists.ts"
import { ALREADY, type By, Mapped } from "./scene.ts"
import { giveBack } from "./turns.ts"

const SEEN = 1n

/** The copy has all that the home has, and its own notes up to this turn. */
function catchUp(m: Mapped, { calls, caller }: By, company = 0): void {
  const map = m.inMemory(M.Maps)
  const turn = m.inMemory(M.Turn)
  assert.equal(calls.call("mapping_exchange", caller, map, SEEN, turn, true), 0)
  assert.equal(m.ofMap(map, MemoryMap.Seen), Number(SEEN))
  assert.equal(m.ofMap(map, MemoryMap.Brought), turn - company)
}
const split = (m: Mapped, { calls, caller }: By, mover = m.child): number =>
  calls.call("mapping_split", caller, mover)
const splits = (prepare: Check["prepare"]): Check => ({
  prepare,
  between: Between.STEPS,
  states: (m) => [apart(m)],
  call: (m, by) => assert.equal(split(m, by), 0),
  again: (m, by) => {
    eitherWay(split(m, by), ALREADY.LEFT)
    assert.ok(m.h.world.kernel.proc(m.child, P.Memory) < 0, "the child has copies")
  },
})
/** The program has the number of its child already, so the fork can't fail any more. Only that program ends then, and it is told. */
const refuses = (prepare: Check["prepare"]): Check => ({
  prepare,
  between: Between.STEPS,
  states: (m) => [
    {
      name: "with the program killed",
      words: [[m.wordOfProcess(m.task.slot, P.Kill), Signal.KILL]],
      wakes: [m.task.slot],
    },
  ],
  call: (m, by) => {
    const { kernel } = m.h.world
    const before = kernel.proc(m.task.slot, P.Wake)
    assert.equal(split(m, by, m.task.slot), -Errno.AGAIN)
    assert.notEqual(kernel.proc(m.task.slot, P.Wake), before, "the program was not woken")
  },
  again: (m, by) => {
    assert.equal(split(m, by, m.task.slot), -Errno.AGAIN)
    const { kernel } = m.h.world
    assert.equal(kernel.proc(m.task.slot, P.Kill), Signal.KILL)
    assert.equal(kernel.proc(m.child, P.Kill), 0, "the child goes on")
  },
})

export const copies: Readonly<Record<string, Check>> = {
  "say what a copy has": {
    prepare: (h) => {
      const m = new Mapped(h).filled().written().held()
      m.putInMap(m.inMemory(M.Maps), MemoryMap.Brought, m.inMemory(M.Turn) - 1)
      return m
    },
    between: Between.NOTHING,
    call: catchUp,
    again: (m, by) => {
      catchUp(m, by)
      giveBack(m, by)
    },
  },
  // Another thread may have looked at the notes just before, so the copy has them only up to the turn before.
  "say what a copy has that another thread uses too": {
    prepare: (h) => {
      const m = new Mapped(h).filled().written().held().accompanied()
      m.putInMap(m.inMemory(M.Maps), MemoryMap.Brought, m.inMemory(M.Turn) - 2)
      return m
    },
    between: Between.NOTHING,
    call: (m, by) => catchUp(m, by, 1),
    again: (m, by) => {
      catchUp(m, by, 1)
      giveBack(m, by)
    },
  },
  "give a child copies of its own": splits((h) => new Mapped(h).filled().forked()),
  "give a child copies of two parts": splits((h) => mappedTwice(new Mapped(h)).forked()),
  "find no room for the copies of a program that waits": refuses((h) =>
    crowded(new Mapped(h).filled(), 0).lent(),
  ),
  "find room for one of the copies of a program that waits": refuses((h) =>
    crowded(mappedTwice(new Mapped(h)), 1).lent(),
  ),
}
