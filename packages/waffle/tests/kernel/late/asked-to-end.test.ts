/** Whether the handlers of a call were for a signal that asks the program to end, when several come. Then a download ends. */
import { describe, expect, test } from "bun:test"
import { SignalInfo } from "../../../kernel/abi/calls.ts"
import { Disposition, Signal } from "../core.ts"
import { makeWorld } from "../world.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"

// This tries objects and calls that only the core in TypeScript has. The file goes with that one.
await chooseForFile(Core.TYPESCRIPT)

const { INT, ALRM } = Signal

type World = ReturnType<typeof makeWorld>
/** How a program takes a signal: with who sent it, or by `signal(0, 0)`, see docs/host-abi.md. */
const WAYS = {
  claim_signal: ({ calls, seat }: World) => calls.claim(seat.proc, new SignalInfo()),
  "signal(0, 0)": ({ calls, seat }: World) => calls.signal(seat.proc, 0, 0),
} as const
type Way = keyof typeof WAYS
const ways: readonly Way[] = ["claim_signal", "signal(0, 0)"]

function scene(way: Way) {
  const world = makeWorld()
  const { calls, kernel, seat } = world
  const task = seat.proc
  for (const signal of [INT, ALRM]) kernel.dispose(task.slot, signal, Disposition.Handle, false)
  /** A handler for `signal` begins. */
  const takes = (signal: Signal): void => {
    expect(kernel.kill(task.pid, signal)).toBe(0)
    expect(WAYS[way](world)).toBe(signal)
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
