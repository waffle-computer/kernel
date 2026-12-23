/** A program can catch an exception that comes out of a call. What the call has noted for itself ends with it. */
import { expect, test } from "bun:test"
import { BLOCK, type Calls } from "../../../kernel/abi/calls.ts"
import { gate, SLOW } from "../../../kernel/abi/gate.ts"
import {
  Jspi,
  jspiPlacement,
  newSeat,
  parkPlacement,
  type Placement,
  Restart,
  type Seat,
} from "../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"

type Nobody = object
/** A kernel in which nothing happens. */
const calls = {
  gone: () => false,
  deliverable: () => false,
  spent: () => false,
  tick: () => 0,
  cutShort: () => false,
} as unknown as Calls<Nobody>
/** How a program waits, and how it calls an import that may wait. */
interface Way {
  readonly placement: Placement<Nobody>
  readonly run: (call: WebAssembly.ImportValue) => Promise<unknown>
}
const WAYS: Readonly<Record<string, Way>> = {
  "a stack that is put aside": {
    placement: jspiPlacement(calls, async () => {}),
    run: (call) => Jspi.promising(call)(),
  },
  "a stack that is put aside, without a gate": {
    placement: jspiPlacement(calls, async () => {}, false),
    // The gate stands in for the program: only WebAssembly can call what may put its stack aside.
    run: (call) => Jspi.promising(gate("", () => SLOW, call))(),
  },
  "a Worker that stops": {
    placement: parkPlacement(calls, () => {}),
    run: async (call) => (call as () => unknown)(),
  },
}
interface Noted {
  readonly seat: Seat<Nobody>
  forgotten: number
}
/** Makes a call that notes something each time it is asked, and throws `error` when it is asked as often as `tries` says. */
async function callThatThrows(way: Way, tries: number, error: unknown): Promise<Noted> {
  const noted: Noted = { seat: newSeat<Nobody>({}), forgotten: 0 }
  const { seat } = noted
  seat.notes.push({ putAside: () => () => {}, forget: () => void noted.forgotten++ })
  let asked = 0
  const call = (): number => {
    seat.progress += 9000
    if (++asked === tries) throw error
    return BLOCK
  }
  const spec = { arity: 0, restart: Restart.SYS, interrupted: () => 0, call }
  const thrown = await way.run(way.placement.blocking(seat, spec)).catch((caught) => caught)
  expect(thrown).toBe(error)
  return noted
}
for (const [name, way] of Object.entries(WAYS))
  for (const [when, tries] of [
    ["at once", 1],
    ["after a wait", 2],
  ] as const) {
    test(`${name}: nothing is left of a call that threw ${when}`, async () => {
      const { seat, forgotten } = await callThatThrows(way, tries, new RangeError("a full stack"))
      expect([seat.progress, forgotten]).toEqual([0, 1])
    })
    test(`${name}: nothing is touched for a program that left ${when}`, async () => {
      const { forgotten } = await callThatThrows(way, tries, LEAVE)
      expect(forgotten).toBe(0)
    })
  }
