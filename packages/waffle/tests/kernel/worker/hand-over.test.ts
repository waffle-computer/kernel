/** What goes with a process to another Worker. */
import { expect, test } from "bun:test"
import { NO_LIMIT } from "../../../kernel/abi/calls.ts"
import { Task } from "../../../kernel/core.ts"
import { packState, unpackState } from "../../../kernel/worker/hand-over.ts"

const CORE = 4
const STACK = 3

test("a process has its limits in the next Worker as they were, with all of their bits", () => {
  const here = new Task(1, 2)
  here.limits.set(CORE, [2n ** 53n + 1n, NO_LIMIT - 1n])
  here.limits.set(STACK, [0n, NO_LIMIT])
  here.entry = { number: 7, argument: 1024 }
  here.alarmEvery = 2.5
  const strings = new Uint8Array([1, 2, 3])
  const state = packState(here)
  const block = new Uint8Array(state.length + strings.length)
  block.set(state)
  block.set(strings, state.length)

  const there = new Task(1, 2)
  expect(unpackState(block, there)).toEqual(strings)
  expect(there.limits).toEqual(here.limits)
  expect(there.entry).toEqual(here.entry)
  expect([there.alarm, there.alarmEvery]).toEqual([Infinity, 2.5])
})
test("a process without limits of its own has none in the next Worker either", () => {
  const there = new Task(1, 2)
  expect(unpackState(packState(new Task(1, 2)), there).length).toBe(0)
  expect(there.limits.size).toBe(0)
  expect(there.entry).toBeUndefined()
})
