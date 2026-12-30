/** Whether the handlers of a call were for a signal that asks the program to end, when several come. Then a download ends. */
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { HostSignals } from "../host-signals.ts"
import { afterAll, describe, expect, test } from "bun:test"
import { Signal } from "../../../kernel/tables/layout.ts"
import { makeWorld, type World } from "../world.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const { INT, ALRM } = Signal
/** A place in the program's memory for what it learns of a signal. */
const INFO = 1024

/** How a program takes a signal: with who sent it, or by `signal(0, 0)`, see docs/host-abi.md. */
const WAYS = {
  claim_signal: ({ by, seat }: World) => by.call(seat.proc, "claim_signal", INFO),
  "signal(0, 0)": ({ by, seat }: World) => by.call(seat.proc, "signal", 0, 0),
} as const
type Way = keyof typeof WAYS
const ways: readonly Way[] = ["claim_signal", "signal(0, 0)"]

function scene(way: Way) {
  const world = makeWorld()
  const { calls, kernel, seat } = world
  const task = seat.proc
  for (const signal of [INT, ALRM]) world.by.setSignal(task, signal, SignalMode.HANDLE)
  /** A handler for `signal` begins. */
  const takes = (signal: Signal): void => {
    expect(new HostSignals(kernel).kill(task.pid, signal)).toBe(0)
    expect(Math.abs(WAYS[way](world))).toBe(signal)
  }
  return { begins: () => calls.handling(task), takes }
}

describe.each(ways)("with %s", (way) => {
  test("a handler for SIGINT still asks to end when another one has interrupted it", () => {
    const { begins, takes } = scene(way)
    const outer = begins()
    takes(INT)
    const inner = begins()
    takes(ALRM)
    expect(inner()).toBe(false)
    expect(outer()).toBe(true)
  })
  test("a handler for SIGINT that runs inside of another one ends only the call of that one", () => {
    const { begins, takes } = scene(way)
    const outer = begins()
    takes(ALRM)
    const inner = begins()
    takes(INT)
    expect(inner()).toBe(true)
    expect(outer()).toBe(false)
  })
  test("the first signal that a handler was called for counts, also when its call takes one more", () => {
    const { begins, takes } = scene(way)
    const over = begins()
    takes(INT)
    takes(ALRM)
    expect(over()).toBe(true)
  })
})
