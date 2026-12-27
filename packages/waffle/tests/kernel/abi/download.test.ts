/** What ends a call that waits for a download, see "Signals during a download" in docs/host-abi.md. */
import { expect, test } from "bun:test"
import { BLOCK, type Calls } from "../../../kernel/abi/calls.ts"
import {
  type BlockingImport,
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
const CUT = -27
const DONE = 5
/** What the C library answers for a handler. */
const RAN = 1
const RESTARTS = RAN | 2
const CANCELLED = RAN | 4
/** The C library's `longjmp` throws one of these. */
const JUMP = new WebAssembly.Tag({ parameters: [] })

interface Handler {
  readonly answers: number
  readonly asksToEnd: boolean
}
const asks = (answers: number): Handler => ({ answers, asksToEnd: true })
const other = (answers: number): Handler => ({ answers, asksToEnd: false })

/** A kernel in which these signals come one after another while a call waits, each before the next wait. */
function kernelWith(handlers: readonly (readonly Handler[])[]) {
  const due: Handler[] = []
  let waits = 0
  const comes = (): void => void due.push(...(handlers[waits++] ?? []))
  let current: Handler | undefined
  const calls = {
    gone: () => false,
    spent: () => false,
    tick: () => 0,
    deliverable: () => due.length > 0,
    handling: () => () => current?.asksToEnd === true,
    isAskedToEnd: () => due.some(({ asksToEnd }) => asksToEnd),
  } as unknown as Calls<Nobody>
  const dispatch = (): number => {
    current = due.shift()!
    return current.answers
  }
  return { calls, comes, dispatch, waited: () => waits }
}
type Run = (call: WebAssembly.ImportValue) => Promise<unknown>
type Way = (calls: Calls<Nobody>, wait: () => void) => { placement: Placement<Nobody>; run: Run }
const WAYS: Readonly<Record<string, Way>> = {
  "a stack that is put aside": (calls, wait) => ({
    placement: jspiPlacement(calls, async () => wait()),
    run: (call) => Jspi.promising(call)(),
  }),
  "a Worker that stops": (calls, wait) => ({
    placement: parkPlacement(calls, wait),
    run: async (call) => (call as () => unknown)(),
  }),
}
/** It is there after the third wait. A call may look at it as often as it wants. */
const WAITS = 3
function download(waited: () => number): BlockingImport {
  const call = (): number => (waited() < WAITS ? BLOCK : DONE)
  return { arity: 0, restart: Restart.DOWNLOAD, interrupted: () => CUT, call }
}

const SCENES: Readonly<Record<string, [handlers: (readonly Handler[])[], result: number]>> = {
  "no signal": [[], DONE],
  "a signal that asks the program to end": [[[asks(RAN)]], CUT],
  "the same with SA_RESTART": [[[asks(RESTARTS)]], DONE],
  "another signal": [[[other(RAN)]], DONE],
  "another signal, and then one that asks": [[[other(RAN)], [asks(RAN)]], CUT],
  "both at once, and the other one is first": [[[other(RESTARTS), asks(RAN)]], CUT],
  "both at once, and the other one is second": [[[asks(RAN), other(RESTARTS)]], CUT],
  "a cancel": [[[other(CANCELLED)]], CUT],
}
for (const [way, make] of Object.entries(WAYS)) {
  for (const [name, [handlers, result]] of Object.entries(SCENES))
    test(`${way}, a download and ${name}`, async () => {
      const { calls, comes, dispatch, waited } = kernelWith(handlers)
      const { placement, run } = make(calls, comes)
      const seat = newSeat<Nobody>({})
      seat.dispatch = dispatch
      expect(await run(placement.blocking(seat, download(waited)))).toBe(result)
    })

  test(`${way}: without a dispatcher only a signal that asks ends the wait, and it stays`, async () => {
    const { calls, comes, waited } = kernelWith([[asks(RAN)]])
    const { placement, run } = make(calls, comes)
    expect(await run(placement.blocking(newSeat<Nobody>({}), download(waited)))).toBe(CUT)
    expect(calls.deliverable({})).toBe(true)
  })

  test(`${way}: a signal that the program leaves where it is ends nothing, since its handler may restart calls`, async () => {
    const { calls, comes, waited } = kernelWith([[asks(RESTARTS)]])
    const { placement, run } = make(calls, comes)
    const seat = newSeat<Nobody>({})
    let looks = 0
    seat.dispatch = () => {
      looks++
      return 0
    }
    expect(await run(placement.blocking(seat, download(waited)))).toBe(DONE)
    expect(looks).toBeGreaterThan(0)
  })
}

type ImportOf = (
  placement: Placement<Nobody>,
  seat: Seat<Nobody>,
  spec: BlockingImport,
) => WebAssembly.ImportValue
const KINDS: Readonly<Record<string, ImportOf>> = {
  "a call": (placement, seat, spec) => placement.blocking(seat, spec),
  "a wait within a call": (placement, seat, { call, restart }) =>
    placement.plain(seat, call as WebAssembly.ImportValue, "", { restart, interrupted: () => CUT }),
}
/** What becomes of a note when a handler throws this. */
async function noted(way: Way, importOf: ImportOf, error: unknown): Promise<string[]> {
  const { calls, comes, waited } = kernelWith([[other(RAN)]])
  const { placement, run } = way(calls, comes)
  const seat: Seat<Nobody> = newSeat<Nobody>({})
  const seen: string[] = []
  seat.notes.push({
    putAside: () => (seen.push("aside"), () => void seen.push("back")),
    forget: () => void seen.push("over"),
    leave: () => void seen.push("left"),
  })
  seat.dispatch = () => {
    throw error
  }
  const thrown = await run(importOf(placement, seat, download(waited))).catch((caught) => caught)
  expect(thrown).toBe(error)
  return seen
}
for (const [kind, importOf] of Object.entries(KINDS)) {
  test.each(Object.entries(WAYS))(
    `%s: a handler that jumps out of ${kind} ends that and nothing else`,
    async (_, way) => {
      const jump = new WebAssembly.Exception(JUMP, [])
      expect(await noted(way, importOf, jump)).toEqual(["aside", "back", "over", "left"])
    },
  )
  test.each(Object.entries(WAYS))(
    `%s: a handler during ${kind} that ends the program touches nothing`,
    async (_, way) => {
      expect(await noted(way, importOf, LEAVE)).toEqual(["aside"])
    },
  )
}
