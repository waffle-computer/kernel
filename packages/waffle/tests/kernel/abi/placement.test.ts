import { expect, test } from "bun:test"
import { BLOCK, type Calls } from "../../../kernel/abi/calls.ts"
import {
  type BlockingImport,
  Jspi,
  jspiPlacement,
  newSeat,
  Restart,
} from "../../../kernel/abi/placement.ts"

interface Proc {
  readonly name: string
  wake?: () => void
}
const never = (): number => {
  throw new Error("no handler ran")
}
/** As much of a kernel as programs need that wait and get no signals. */
const quiet = {
  gone: () => false,
  spent: () => false,
  deliverable: () => false,
  tick: () => 0,
} as unknown as Calls<Proc>
const waiting = (p: Proc): Promise<void> => new Promise((resolve) => void (p.wake = resolve))
/** Waits once, and then answers with the program's own number and the arguments. */
function once(base: number, more: Partial<BlockingImport> = {}): BlockingImport {
  let asked = 0
  const call = (a: number, b: number): number => (asked++ === 0 ? BLOCK : base + a * 10 + b)
  return { arity: 2, restart: Restart.NOINTR, interrupted: never, call, ...more }
}
/** A program that makes one call. */
const run = (call: WebAssembly.ImportValue): ((...args: unknown[]) => unknown) =>
  Jspi.promising(call) as (...args: unknown[]) => unknown

test("programs that wait at the same time each get the rest of their own call", async () => {
  const placement = jspiPlacement<Proc>(quiet, waiting)
  const procs: readonly Proc[] = [{ name: "a" }, { name: "b" }, { name: "c" }]
  const results = procs.map((proc, i) =>
    run(placement.blocking(newSeat(proc), once(1000 * i)))(i, 7),
  )
  for (const { wake } of procs.toReversed()) wake!()
  expect(await Promise.all(results)).toEqual([7, 1017, 2027])
})

test("a call with a 64-bit argument waits like any other", async () => {
  const placement = jspiPlacement<Proc>(quiet, waiting)
  const proc: Proc = { name: "a" }
  const result = run(placement.blocking(newSeat(proc), once(5, { signature: "nf" })))(3n, 4n)
  proc.wake!()
  expect(await result).toBe(39)
})

test("a call that seldom waits is made again after its wait", async () => {
  const placement = jspiPlacement<Proc>(quiet, waiting, 256)
  const [one, other]: Proc[] = [{ name: "a" }, { name: "b" }]
  const waits = { restart: Restart.NOINTR, interrupted: never }
  const [first, second] = [one!, other!].map((proc, i) =>
    run(placement.plain(newSeat(proc), once(100 * i).call as never, "ii", waits))(1, 2),
  )
  other!.wake!()
  one!.wake!()
  expect(await Promise.all([first, second])).toEqual([12, 112])
})

test("a call that is done at once needs no stack that can be put aside", () => {
  const placement = jspiPlacement<Proc>(quiet, waiting)
  const spec: BlockingImport = { ...once(0), call: (a, b) => a + b }
  const call = placement.blocking(newSeat({ name: "a" }), spec) as unknown as typeof spec.call
  expect(call(2, 3, 0, 0, 0)).toBe(5)
})
