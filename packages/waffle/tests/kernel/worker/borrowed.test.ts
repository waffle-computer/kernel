/**
 * Of a `vfork` parent only the stack is saved. When its child lends their memory to a process of its own and is killed, the
 * parent gets what was saved of the child, with its own stack put back.
 */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { expect, test } from "bun:test"
import { PAGE, type Snapshot, wholeFrom } from "../../../kernel/worker/program.ts"

const PAGES = 4
const STACK_TOP = 2 * PAGE
const ARENA = { from: 3 * PAGE, end: 3 * PAGE + 100 }
const OF_PARENT = 255
const childs = Uint8Array.from({ length: PAGES * PAGE }, (_, at) => at % OF_PARENT)
const taskOf = (slot: number): Task => makeTask(slot, slot, slot, 0)

test.each([
  {
    about: "the child has more on the stack",
    parentFrom: PAGE,
    childFrom: PAGE - 500,
    spare: PAGE,
  },
  { about: "the parent has more", parentFrom: PAGE - 500, childFrom: PAGE, spare: PAGE },
  {
    about: "the parent has more than there is room for",
    parentFrom: 0,
    childFrom: PAGE,
    spare: 500,
  },
])("$about", ({ parentFrom, childFrom, spare }) => {
  const bytes = new Uint8Array(childs.length - childFrom + spare)
  bytes.set(childs.subarray(childFrom))
  const ranges = [{ from: childFrom, end: childs.length }]
  const child: Snapshot = { proc: taskOf(2), bytes, ranges, pages: PAGES, arena: 0, shared: false }
  const parent: Snapshot = {
    proc: taskOf(1),
    bytes: new Uint8Array(STACK_TOP - parentFrom + ARENA.end - ARENA.from).fill(OF_PARENT),
    ranges: [{ from: parentFrom, end: STACK_TOP }, ARENA],
    pages: PAGES - 1,
    arena: ARENA.from,
    shared: true,
  }
  const wanted = childs.slice().fill(OF_PARENT, parentFrom, STACK_TOP)
  wanted.fill(OF_PARENT, ARENA.from, ARENA.end)

  const all = wholeFrom(child, parent)
  const from = Math.min(parentFrom, childFrom)
  expect(all).toMatchObject({ proc: parent.proc, pages: PAGES, arena: ARENA.from, shared: false })
  expect(all.ranges).toEqual([{ from, end: childs.length }])
  const saved = all.bytes.subarray(0, childs.length - from)
  expect(Buffer.compare(saved, wanted.subarray(from))).toBe(0)
})
