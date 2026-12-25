/**
 * What comes out of a call that ends by an exception. The program goes on only after one of its own, which a signal handler has
 * thrown, and then nothing is left of what the call had noted for itself.
 */
import { expect, test } from "bun:test"
import { BLOCK, type Calls } from "../../../kernel/abi/calls.ts"
import { SLOW } from "../../../kernel/abi/gate.ts"
import {
  type BlockingImport,
  causeOf,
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
/** A kernel in which nothing happens, but `isDue` says whether a signal has come. */
const callsWith = (isDue: () => boolean): Calls<Nobody> =>
  ({
    gone: () => false,
    deliverable: isDue,
    spent: () => false,
    tick: () => 0,
    cutShort: () => false,
  }) as unknown as Calls<Nobody>
const CAUGHT = -77
/** A program that calls `call`, catches all that can be caught, and then goes on and answers `CAUGHT`. */
function programWith(call: WebAssembly.ImportValue): () => number {
  const code = [
    0, 0x02, 0x40, 0x1f, 0x40, 1, 2, 0, 0x10, 0, 0x0f, 0x0b, 0x0b, 0x41, 0xb3, 0x7f, 0x0b,
  ]
  const module = new WebAssembly.Module(
    new Uint8Array(
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
        [1, 5, 1, 0x60, 0, 1, 0x7f],
        [2, 7, 1, 1, 0x67, 1, 0x70, 0, 0],
        [3, 2, 1, 0],
        [7, 5, 1, 1, 0x66, 0, 1],
        [10, code.length + 2, 1, code.length],
        code,
      ),
    ),
  )
  return new WebAssembly.Instance(module, { g: { p: call } }).exports.f as () => number
}

/** How a program waits, how it is entered, and what else its call has. */
interface Way {
  readonly placement: (calls: Calls<Nobody>) => Placement<Nobody>
  readonly enter: (program: () => number) => Promise<number>
  readonly more?: Partial<BlockingImport>
}
const WAYS: Readonly<Record<string, Way>> = {
  "a stack that is put aside": {
    placement: (calls) => jspiPlacement(calls, async () => {}),
    enter: (program) => Jspi.promising(program)(),
  },
  "a stack that is put aside, after a quick try": {
    placement: (calls) => jspiPlacement(calls, async () => {}),
    enter: (program) => Jspi.promising(program)(),
    more: { quick: () => SLOW },
  },
  "a Worker that stops": {
    placement: (calls) => parkPlacement(calls, () => {}),
    enter: async (program) => program(),
  },
}
interface Ended {
  readonly seat: Seat<Nobody>
  /** What came out of the program: its answer, or why it is over. */
  readonly out: unknown
  /** How often a note was forgotten. */
  readonly forgotten: number
  /** How often it was told that an exception of the program had left the call. */
  readonly left: number
}
/** A program makes a call that notes something each time it is asked, and `end` says what it answers at last. */
async function run(way: Way, tries: number, end: (seat: Seat<Nobody>) => number): Promise<Ended> {
  const seat = newSeat<Nobody>({})
  let [asked, forgotten, left] = [0, 0, 0]
  seat.notes.push({
    putAside: () => () => {},
    forget: () => void forgotten++,
    leave: () => void left++,
  })
  const call = (): number => {
    seat.progress += 9000
    return ++asked === tries ? end(seat) : BLOCK
  }
  const spec = { arity: 0, restart: Restart.SYS, interrupted: () => 0, call, ...way.more }
  const placement = way.placement(callsWith(() => seat.dispatch !== undefined))
  const program = programWith(placement.blocking(seat, spec))
  const out = await way.enter(program).catch((caught: unknown) => caught)
  return { seat, out, forgotten, left }
}
const throwing = (error: unknown) => (): never => {
  throw error
}
const TAG = new WebAssembly.Tag({ parameters: [] })

for (const [name, way] of Object.entries(WAYS))
  for (const [when, tries] of [
    ["at once", 1],
    ["after a wait", 2],
  ] as const) {
    test(`${name}: a call that breaks down ${when} ends its program`, async () => {
      const error = new RangeError("a full stack")
      const { seat, out } = await run(way, tries, throwing(error))
      expect(out).toBeInstanceOf(WebAssembly.RuntimeError)
      expect(causeOf(seat, out)).toBe(error)
      expect(causeOf(seat, out)).toBe(out)
    })
    test(`${name}: a program that is ended ${when} does not go on`, async () => {
      const { seat, out, forgotten } = await run(way, tries, throwing(LEAVE))
      expect(causeOf(seat, out)).toBe(LEAVE)
      expect(forgotten).toBe(0)
    })
    test(`${name}: a handler ends a call that waits with an exception of its program ${when}`, async () => {
      const { seat, out, forgotten, left } = await run(way, tries, (seat) => {
        seat.dispatch = throwing(new WebAssembly.Exception(TAG, []))
        return BLOCK
      })
      expect(out).toBe(CAUGHT)
      expect([seat.progress, forgotten, left, seat.broken.value]).toEqual([0, 1, 1, undefined])
    })
  }
