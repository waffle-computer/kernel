/** Whether the handlers of a call were for a signal that asks the program to end, when several come. Then a download ends. */
import { expect, test } from "bun:test"
import { SignalInfo } from "../../../kernel/abi/calls.ts"
import { Disposition, Signal } from "../core.ts"
import { makeWorld } from "../world.ts"

const { INT, ALRM } = Signal

function scene() {
  const { calls, kernel, seat } = makeWorld()
  const task = seat.proc
  for (const signal of [INT, ALRM]) kernel.dispose(task.slot, signal, Disposition.Handle, false)
  /** A handler for `signal` begins. */
  const takes = (signal: Signal): void => {
    expect(kernel.kill(task.pid, signal)).toBe(0)
    expect(calls.claim(task, new SignalInfo())).toBe(signal)
  }
  return { begins: () => calls.handling(task), takes }
}

test("a handler for SIGINT still asks to end when another one has interrupted it", () => {
  const { begins, takes } = scene()
  const outer = begins()
  takes(INT)
  const inner = begins()
  takes(ALRM)
  expect(inner()).toBe(false)
  expect(outer()).toBe(true)
})
test("a handler for SIGINT that runs inside of another one ends only the call of that one", () => {
  const { begins, takes } = scene()
  const outer = begins()
  takes(ALRM)
  const inner = begins()
  takes(INT)
  expect(inner()).toBe(true)
  expect(outer()).toBe(false)
})
test("the first signal that a handler was called for counts, also when its call takes one more", () => {
  const { begins, takes } = scene()
  const over = begins()
  takes(INT)
  takes(ALRM)
  expect(over()).toBe(true)
})
