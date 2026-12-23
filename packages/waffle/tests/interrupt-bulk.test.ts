import { expect, test } from "bun:test"
import { InterruptProfile } from "../core/interrupt-profile.ts"
import { rewriteInterrupts } from "../interrupt/rewriter.ts"
import { PAGE_BYTES as PAGE } from "../memory/wasm-pages.ts"
import { compileWat } from "./fixtures/preview1-runtime.ts"

const PAGES = 80
const SIZE = PAGES * PAGE
/** What a long fill or copy does between two checks. */
const PIECE = 1 << 20
const LONG = 3 * PIECE + 4567

const source = await compileWat(
  "bulk.wat",
  `(module
    (import "env" "memory" (memory ${PAGES} ${PAGES} shared))
    (func (export "fill") (param i32 i32 i32)
      (memory.fill (local.get 0) (local.get 1) (local.get 2)))
    (func (export "copy") (param i32 i32 i32)
      (memory.copy (local.get 0) (local.get 1) (local.get 2))))`,
)

type Move = "fill" | "copy"
/** A program for threads, and a view of its memory, which other threads would have too. */
function start(isStopped: (asked: number) => boolean = () => false) {
  const memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true })
  let asked = 0
  const bytes = rewriteInterrupts(source, { profile: InterruptProfile.Supervised })
  const guest = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    env: { memory },
    runtime_proc: {
      __waffle_fatal: () => Number(isStopped(++asked)),
      __waffle_wait32: () => 0,
      __waffle_wait64: () => 0,
    },
  })
  const move = (name: Move, ...values: readonly [number, number, number]): void => {
    const run = guest.exports[name]
    if (typeof run !== "function") throw new Error(`The program has no ${name}`)
    run(...values)
  }
  return { memory: new Uint8Array(memory.buffer), move, asked: () => asked }
}
/** Bytes that differ from their neighbours at any distance the moves use. */
const pattern = () => Uint8Array.from({ length: SIZE }, (_, at) => at % 251)

test("a long fill or copy of shared memory does what the instruction does", () => {
  const { memory, move } = start()
  move("fill", 5, 0x12ab, LONG)
  expect(Bun.deepEquals(memory, new Uint8Array(SIZE).fill(0xab, 5, 5 + LONG))).toBe(true)

  const distances = [1, 1000, PIECE - 1, PIECE, PIECE + 1]
  for (const [to, from] of distances.flatMap((by) => [
    [by, 0],
    [0, by],
  ])) {
    memory.set(pattern())
    move("copy", to!, from!, LONG)
    const expected = pattern().copyWithin(to!, from!, from! + LONG)
    expect(Bun.deepEquals(memory, expected), `from ${from} to ${to}`).toBe(true)
  }
})

test("a fill or copy that leaves the memory writes nothing", () => {
  const { memory, move } = start()
  const outside: readonly (readonly [Move, number, number, number])[] = [
    ["fill", SIZE - LONG + 1, 1, LONG],
    ["fill", 1, 1, -1],
    ["copy", SIZE - LONG + 1, 0, LONG],
    ["copy", 0, SIZE - LONG + 1, LONG],
    ["copy", 1, 0, -1],
  ]
  for (const [name, ...values] of outside)
    expect(() => move(name, ...values), `${name} ${values}`).toThrow(WebAssembly.RuntimeError)
  expect(memory.every((byte) => byte === 0)).toBe(true)
})

test("a stop comes between two pieces", () => {
  const { memory, move, asked } = start((times) => times === 2)
  expect(() => move("fill", 0, 1, SIZE)).toThrow(WebAssembly.RuntimeError)
  expect(asked()).toBe(2)
  // Each piece is counted before it is done.
  expect(memory.lastIndexOf(1) + 1).toBe(PIECE)
})
