import { expect, test } from "bun:test"
import { compileWat } from "../../fixtures/compile-wat.ts"
import { type Sim, stoppable, transparent } from "./sim.ts"

const PAGE = 65536
const END = 2 * PAGE
const HIGH = 2 ** 31
const VALUE = 0x1ab
const SITE = 17
const instructions = new WebAssembly.Module(
  await compileWat(
    "bulk.wat",
    `(module
      (import "env" "memory" (memory 1 65536 shared))
      (func (export "copy") (param i32 i32 i32)
        (memory.copy (local.get 0) (local.get 1) (local.get 2)))
      (func (export "fill") (param i32 i32 i32)
        (memory.fill (local.get 0) (local.get 1) (local.get 2))))`,
  ),
)

type Args = [to: number, fromOrValue: number, length: number]
type Op = keyof Pick<Sim, "copy" | "fill">
type Instructions = Record<Op, (...args: Args) => void>

function fixture(pages: number, start: number) {
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
  const wasm = new WebAssembly.Instance(instructions, { env: { memory } }).exports as Instructions
  const bytes = new Uint8Array(memory.buffer, start)
  const seed = Uint8Array.from(bytes, (_, i) => i % 251)
  return { memory, wasm, bytes, seed }
}
const small = fixture(2, 0)

function compare(op: Op, args: Args, part?: Args, run = small): void {
  const { memory, wasm, bytes, seed } = run
  bytes.set(seed)
  wasm[op](...(part ?? args))
  const expected = bytes.slice()
  const [to, operand, length] = args
  for (const make of part ? [stoppable] : [transparent, stoppable]) {
    bytes.set(seed)
    let pauses = 0
    const stop = new Error("stopped")
    const seen: number[][] = []
    const look = (site: number, address: number) => seen.push([site, address, pauses])
    const step = () => {
      pauses++
      if (pauses === 1) expect(bytes.every((byte, i) => byte === seed[i])).toBe(true)
      if (part && pauses === 2) throw stop
    }
    const sim = make(memory, step, look)
    const call = () => sim[op](SITE, to | 0, operand | 0, length)
    if (part) expect(call).toThrow(stop)
    else call()
    expect(pauses).toBe(make === transparent ? 1 : 2)
    if (make === stoppable) expect(seen).toEqual([[SITE, to | 0, 0]])
    expect(
      bytes.every((byte, i) => byte === expected[i]),
      make.name,
    ).toBe(true)
  }
}

test.each([0, 1, 3, 4, 5, PAGE - 1, PAGE, PAGE + 1])(
  "shared copy and fill of %i bytes",
  (length) => {
    const from = PAGE - 3
    for (const to of [0, from - 1, from, from + 1, END - length])
      compare("copy", [to, from, length])
    compare("fill", [from, VALUE, length])
    compare("fill", [END - length, VALUE, length])
  },
)

test("a zero-length copy may start at the end of memory", () => {
  compare("copy", [0, END, 0])
})

test("shared copy and fill across the sign bit of an i32", () => {
  // Touch only the two pages around 2 GiB.
  const high = fixture(HIGH / PAGE + 1, HIGH - PAGE)
  compare("copy", [HIGH + 1, HIGH - 2, 9], undefined, high)
  compare("copy", [HIGH - 2, HIGH + 1, 9], undefined, high)
  compare("fill", [HIGH + 1, VALUE, 9], undefined, high)
  compare("copy", [HIGH + 1, HIGH - 2, 9], [HIGH + 5, HIGH + 2, 5], high)
})

test("the second pause leaves only the first part in memory", () => {
  compare("copy", [7, 9, 9], [7, 9, 4])
  compare("copy", [9, 7, 9], [13, 11, 5])
  compare("copy", [40, 7, 9], [40, 7, 4])
  compare("fill", [7, VALUE, 9], [7, VALUE, 4])
})

const invalid: [Op, ...Args][] = [
  ["copy", END - 3, 0, 4],
  ["copy", 0, END - 3, 4],
  ["copy", END + 1, 0, 0],
  ["copy", 0, END + 1, 0],
  ["copy", 0, 1, -1],
  ["copy", -1, 0, 1],
  ["fill", END - 3, VALUE, 4],
  ["fill", END + 1, VALUE, 0],
  ["fill", 0, VALUE, -1],
  ["fill", -1, VALUE, 1],
]
test.each(invalid)("%s(%i, %i, %i) traps without writing", (op, to, operand, length) => {
  const { memory, wasm, bytes, seed } = small
  bytes.set(seed)
  expect(() => wasm[op](to, operand, length)).toThrow(WebAssembly.RuntimeError)
  expect(bytes.every((byte, i) => byte === seed[i])).toBe(true)
  for (const make of [transparent, stoppable]) {
    const sim = make(memory, () => {})
    expect(() => sim[op](SITE, to, operand, length)).toThrow(RangeError)
    expect(
      bytes.every((byte, i) => byte === seed[i]),
      make.name,
    ).toBe(true)
  }
})
