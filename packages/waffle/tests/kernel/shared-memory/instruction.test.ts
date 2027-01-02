import { expect, test } from "bun:test"
import { atomicInstruction, ATOMIC_FENCE } from "../../../kernel/shared-memory/exchange/atomic.ts"
import { copy, page, scene } from "./fixture.ts"

const ORIGINAL = 0xfedc_ba98_ffff_ffe1n
const OPERAND = 0x8345_6789_0000_01c3n
const REPLACE = 0x1234_5678_9abc_def0n
const STRIDE = 7
const LAST_WORD = page - BigUint64Array.BYTES_PER_ELEMENT

// Each row starts at the actual Wasm threads opcode. Check all seven shapes,
// including i64 instructions operating on just a byte, halfword or word.
const cases = [
  [0x10, ORIGINAL, ORIGINAL],
  [0x17, 0n, OPERAND],
  [0x1e, ORIGINAL, ORIGINAL + OPERAND],
  [0x25, ORIGINAL, ORIGINAL - OPERAND],
  [0x2c, ORIGINAL, ORIGINAL & OPERAND],
  [0x33, ORIGINAL, ORIGINAL | OPERAND],
  [0x3a, ORIGINAL, ORIGINAL ^ OPERAND],
  [0x41, ORIGINAL, OPERAND],
  [0x48, ORIGINAL, ORIGINAL],
] as const

function checkWord(opcode: number, bytes: number, first: bigint, result: bigint, after: bigint) {
  const op = atomicInstruction(opcode, LAST_WORD, first, REPLACE)
  const buffer = new SharedArrayBuffer(page)
  const word = new BigUint64Array(buffer, LAST_WORD, 1)
  word[0] = ORIGINAL
  const bits = bytes * 8
  const mask = (1n << BigInt(bits)) - 1n
  expect<number>(op.width).toBe(bytes)
  expect(op.canStore).toBe(opcode >= 0x17)
  expect(op.apply(buffer, LAST_WORD)).toBe(result & mask)
  expect(word[0]).toBe((ORIGINAL & ~mask) | (after & mask))
}

test("all Wasm atomic shapes preserve high operands, return the old bits and leave adjacent bytes alone", () => {
  const widths = [4, 8, 1, 2, 1, 2, 4]
  for (const [base, result, after] of cases) {
    for (const [index, bytes] of widths.entries())
      checkWord(base + index, bytes, BigInt.asIntN(64, OPERAND), result, after)
  }
  for (const [index, bytes] of widths.entries())
    checkWord(0x48 + index, bytes, BigInt.asIntN(64, ORIGINAL), ORIGINAL, REPLACE)
})

test("failed and successful compare exchange both publish before the file instruction", () => {
  const { file, map, run, data, twin } = scene()
  const at = copy + LAST_WORD
  const wrong = atomicInstruction(0x49, at, ORIGINAL, REPLACE)
  const right = atomicInstruction(0x49, at, 0n, REPLACE)
  expect(run.exchange(map, file, wrong.onFile(file.buffer))).toEqual({ seen: 1n, value: 0n })
  expect(run.exchange({ ...map, seen: 1n }, file, right.onFile(file.buffer))).toEqual({
    seen: 2n,
    value: 0n,
  })
  expect(file.marks.at(-1)).toBe(2n)
  const words = new DataView(data.buffer)
  expect(words.getBigUint64(at, true)).toBe(REPLACE)
  expect(words.getBigUint64(twin + LAST_WORD, true)).toBe(REPLACE)
})

test("holes use unsigned effective addresses, invalid and unaligned instructions trap", () => {
  expect(atomicInstruction(0x10, -4, 0n, 0n).address).toBe(0xffff_fffc)
  for (const opcode of [ATOMIC_FENCE, 0, 1, 2, 0x0f, 0x48 + STRIDE, -1])
    expect(() => atomicInstruction(opcode, 0, 0n, 0n)).toThrow(WebAssembly.RuntimeError)
  expect(() => atomicInstruction(0x11, 4, 0n, 0n)).toThrow(WebAssembly.RuntimeError)
})
