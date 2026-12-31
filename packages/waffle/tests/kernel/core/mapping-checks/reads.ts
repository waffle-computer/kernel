/** Stops of the calls that only look. Each is made again after a stop, and what the caller had done before is still so: it has the
 * part, and it is in a turn. */
import { strict as assert } from "node:assert"
import { PartState, Turn } from "../../../../kernel/shared-memory/calls.ts"
import { copyOf, differences, tablesOf } from "../../compared-tables.ts"
import { M } from "../../../../kernel/tables/layout.ts"
import { PAGE } from "../disk-volume.ts"
import { PAGE as COPY } from "../mapping-fixture.ts"
import { Between, type Check, Scratch } from "./harness.ts"
import { AFTER, BEYOND, type By, HOLDER, LIVE_PAGES, Mapped, OLD } from "./scene.ts"
import { giveBack } from "./turns.ts"

const LONG = BigUint64Array.BYTES_PER_ELEMENT
const PART_BYTES = 11 * LONG
const MAP_BYTES = 8 * LONG
/** What a visit tells before the bytes of a page. */
const VISIT_BYTES = 3 * LONG
const LITTLE = 100
const WITHIN = 7

type Ask = (m: Mapped, by: By) => number
interface Asked {
  readonly ask: Ask
  readonly bytes: number
  readonly answer: (m: Mapped) => number
}
/** The answer is right, and the stage has what a Worker gets that nobody stops. */
function same(m: Mapped, by: By, { ask, bytes, answer }: Asked): void {
  assert.equal(ask(m, by), answer(m))
  assert.deepEqual(by.calls.stage.slice(0, bytes), m.told)
}
const looks = (asked: Asked, also: (m: Mapped, by: By) => void = () => {}): Check => ({
  prepare: (h) => {
    const m = new Mapped(h, { behind: AFTER }).running().held()
    const { program } = m.file
    const before = copyOf(tablesOf(h.world))
    program.calls.stage.fill(Scratch.FIRST)
    assert.equal(asked.ask(m, program), asked.answer(m))
    assert.deepEqual(differences(tablesOf(h.world), before, true), [], "a look changes nothing")
    m.told = program.calls.stage.slice(0, asked.bytes)
    return m
  },
  between: Between.READS,
  call: (m, by) => {
    same(m, by, asked)
    also(m, by)
  },
  again: (m, by) => {
    same(m, by, asked)
    also(m, by)
    assert.equal(m.busy, HOLDER, "the part that it had")
    assert.equal(m.inMemory(M.In) + m.inMemory(M.InNext), 1, "the turn that it was in")
    giveBack(m, by)
    const { calls, caller } = by
    assert.equal(calls.call("mapping_turn", caller, Turn.Out, m.inMemory(M.Turn)), 0)
  },
})
const visit =
  (offset: number, bytes: number, writes = false): Ask =>
  ({ file: { fd } }, { calls, caller }) =>
    calls.call("mapping_visit", caller, fd, BigInt(offset), bytes, writes)
/** How many bytes a visit can use, and where they begin in the home. */
function visited({ calls: { stage } }: By): readonly bigint[] {
  return Array.from(new BigUint64Array(stage.buffer, stage.byteOffset, VISIT_BYTES / LONG))
}
const mapOf = (m: Mapped): number => m.inMemory(M.Maps)
const partOf = (m: Mapped): number => m.part
const NONE = (): number => 0
const END = BigInt(BEYOND + AFTER.length)

export const reads: Readonly<Record<string, Check>> = {
  "look at a part": looks({
    ask: ({ part }, { calls, caller }) => calls.call("mapping_part", caller, part),
    bytes: PART_BYTES,
    answer: () => PartState.Full,
  }),
  "find a copy": looks({
    ask: (_m, { calls, caller }) => calls.call("mapping_find", caller, COPY + LITTLE, LITTLE),
    bytes: MAP_BYTES,
    answer: mapOf,
  }),
  "go to the next copy": looks({
    ask: (_m, { calls, caller }) => calls.call("mapping_next", caller, 0),
    bytes: MAP_BYTES,
    answer: mapOf,
  }),
  "go to the next copy, filled or not": looks({
    ask: (_m, { calls, caller }) => calls.call("mapping_copy", caller, 0),
    bytes: MAP_BYTES,
    answer: mapOf,
  }),
  "visit bytes that the home has": looks(
    { ask: visit(LITTLE, OLD.length), bytes: VISIT_BYTES, answer: partOf },
    (_m, by) => assert.deepEqual(visited(by), [BigInt(OLD.length), BigInt(LITTLE), END]),
  ),
  "visit bytes that only the file has": looks(
    { ask: visit(BEYOND + WITHIN, PAGE), bytes: VISIT_BYTES, answer: NONE },
    (_m, by) => {
      assert.equal(visited(by)[0], BigInt(AFTER.length - WITHIN))
      const text = by.calls.stage.slice(VISIT_BYTES, VISIT_BYTES + AFTER.length - WITHIN)
      assert.equal(new TextDecoder().decode(text), AFTER.slice(WITHIN))
    },
  ),
  "visit where a write goes": looks(
    { ask: visit(PAGE * LIVE_PAGES, LITTLE, true), bytes: VISIT_BYTES, answer: partOf },
    (_m, by) => assert.equal(visited(by)[0], BigInt(LITTLE)),
  ),
}
