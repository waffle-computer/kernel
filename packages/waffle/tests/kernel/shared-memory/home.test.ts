import { expect, test } from "bun:test"
import { StoreNotes } from "../../../kernel/shared-memory/exchange/contract.ts"
import { dataBytes, futexWord } from "../../../kernel/shared-memory/home.ts"
import { PAGE_BYTES } from "../../../memory/wasm-pages.ts"

const notes = (PAGE_BYTES / StoreNotes.piece) * BigUint64Array.BYTES_PER_ELEMENT
const buffer = new SharedArrayBuffer(PAGE_BYTES + notes)

test("the last data word is unsigned, while the first note is unreachable", () => {
  const end = dataBytes(buffer)
  expect(end).toBe(PAGE_BYTES)
  const word = 0xfedc_ba98_8765_4321n
  Atomics.store(new BigUint64Array(buffer, end - 8, 1), 0, word)
  expect(futexWord(buffer, end - 8, 8)).toBe(word)
  expect(futexWord(buffer, end - 4, 4)).toBe(0xfedc_ba98n)
  expect(() => futexWord(buffer, end, 4)).toThrow(RangeError)
  expect(() => futexWord(buffer, end - 4, 8)).toThrow(RangeError)
})

test("invalid wait words and incomplete buffers are rejected", () => {
  expect(() => futexWord(buffer, -8, 8)).toThrow(RangeError)
  expect(() => futexWord(buffer, 2, 4)).toThrow(RangeError)
  expect(() => futexWord(buffer, 0, 2)).toThrow(RangeError)
  expect(() => dataBytes(new SharedArrayBuffer(PAGE_BYTES))).toThrow(RangeError)
  expect(() => dataBytes(new SharedArrayBuffer(0))).toThrow(RangeError)
})
