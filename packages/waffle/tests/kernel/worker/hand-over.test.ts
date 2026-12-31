/** What goes with a process to another Worker. */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { expect, test } from "bun:test"
import { packState, unpackState } from "../../../kernel/worker/hand-over.ts"

test("a thread began in the next Worker as it did here, and what is sent behind that stays whole", () => {
  const here = makeTask(1, 2)
  here.entry = { number: 7, argument: 1024 }
  const strings = new Uint8Array([1, 2, 3])
  const state = packState(here)
  const block = new Uint8Array(state.length + strings.length)
  block.set(state)
  block.set(strings, state.length)

  const there = makeTask(1, 2)
  expect(unpackState(block, there)).toEqual(strings)
  expect(there.entry).toEqual(here.entry)
})
test("the first thread of a process has no such beginning in the next Worker either", () => {
  const there = makeTask(1, 2)
  expect(unpackState(packState(makeTask(1, 2)), there).length).toBe(0)
  expect(there.entry).toBeUndefined()
})
