/** Stops of `mapping_exchange` and `mapping_split`, which change the copies that memories have of a part. */
import { strict as assert } from "node:assert"
import {
  MAX_MEMORY_MAPS,
  MemoryMap,
  MemoryObject,
  MemoryPart,
} from "../../../../kernel/core/regions.ts"
import { M, P } from "../../core.ts"
import { Between, type Check, eitherWay } from "./harness.ts"
import { ALREADY, type By, Mapped } from "./scene.ts"
import { giveBack } from "./turns.ts"

const SEEN = 1n

/** The copy has all that the home has, and its own notes up to this turn. */
function catchUp(m: Mapped, { calls, caller }: By): void {
  const map = m.inMemory(M.Maps)
  const turn = m.inMemory(M.Turn)
  assert.equal(calls.call("mapping_exchange", caller, map, SEEN, turn, true), 0)
  assert.equal(m.ofMap(map, MemoryMap.Seen), Number(SEEN))
  assert.equal(m.ofMap(map, MemoryMap.Brought), turn)
}
/** The child has its own copy on both lists of the part, and it can write. */
function isApart(m: Mapped): void {
  const copy = -m.h.world.kernel.proc(m.child, P.Memory)
  const first = m.inMemory(M.Maps)
  assert.ok(copy > 0 && copy !== first, `the copy of the child: ${copy}`)
  assert.equal(m.ofMap(copy, MemoryMap.Part), m.part)
  assert.equal(m.ofMap(copy, MemoryMap.NextOfPart), first)
  assert.equal(m.ofFile(MemoryObject.Writers), 2)
}
/** The child, both lists and the count of writers change together. What an undo leaves in the row of a free copy means nothing. */
function isWhole(m: Mapped): readonly string[] {
  const first = m.inMemory(M.Maps)
  const used = Array.from({ length: MAX_MEMORY_MAPS }, (_, i) => i + 1).filter(
    (id) => m.ofMap(id, MemoryMap.Part) !== 0,
  )
  const changed = [
    m.h.world.kernel.proc(m.child, P.Memory) !== 0,
    m.of(MemoryPart.Maps) !== first,
    m.ofFile(MemoryObject.Writers) === 2,
    used.length === 2,
  ]
  return changed.every((one) => one === changed[0]) ? [] : [`a part of the change: ${changed}`]
}
const split = (m: Mapped, { calls, caller }: By): number =>
  calls.call("mapping_split", caller, m.child)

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
  "give a child copies of its own": {
    prepare: (h) => new Mapped(h).filled().forked(),
    between: Between.STEPS,
    during: isWhole,
    call: (m, by) => {
      assert.equal(split(m, by), 0)
      isApart(m)
    },
    again: (m, by) => {
      eitherWay(split(m, by), ALREADY.LEFT)
      isApart(m)
    },
  },
}
