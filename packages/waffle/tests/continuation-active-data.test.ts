import { expect, test } from "bun:test"
import { activeDataRange, type ActiveDataRange } from "../memory/active-data.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { Cursor } from "../memory/code.js"
import { WasmDataSegment, WasmOp, WasmSection } from "../memory/wasm-format.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

const WASM_HEADER_BYTES = 8
const NOTHING: ActiveDataRange = { start: 0, end: 0 }

function invalid(reason: string): never {
  throw new Error(reason)
}

function sectionsOf(bytes: Uint8Array): Map<number, Uint8Array> {
  const cursor = new Cursor(bytes, invalid)
  cursor.skip(WASM_HEADER_BYTES)
  const sections = new Map<number, Uint8Array>()
  while (cursor.at < bytes.length) {
    const id = cursor.byte()
    const length = cursor.leb()
    sections.set(id, bytes.subarray(cursor.at, cursor.at + length))
    cursor.skip(length)
  }
  return sections
}

function segment(offset: number, length: number): string {
  return `(data (i32.const ${offset}) "${"\\aa".repeat(length)}")`
}

/** A module a fork child can restore into, with `body` holding its data and start function. */
async function forkable(body: string, pages = 1) {
  const { imports, exports: runner } = abi
  const bytes = await compileWat(
    "active-data.wat",
    `(module
      (import "${imports.host_module}" "${imports.fork_resume}" (func $resume (result i32)))
      (memory (export "memory") ${pages} 8)
      (func (export "${runner.state}") (result i32) i32.const 0)
      (func (export "${runner.arena}") (result i32) i32.const 0)
      (func (export "${runner.rewind}") (param i32))
      (func (export "${runner.root}") (drop (call $resume)))
      ${body})`,
  )
  return {
    module: new WebAssembly.Module(bytes),
    range: activeDataRange(sectionsOf(bytes), invalid),
  }
}

test("records the range that covers every active segment, whatever its order or overlap", async () => {
  const range = async (body: string) => (await forkable(body)).range
  expect(await range("")).toEqual(NOTHING)
  expect(await range(segment(9000, 10) + segment(5000, 10))).toEqual({ start: 5000, end: 9010 })
  expect(await range(segment(5000, 900) + segment(5100, 10))).toEqual({ start: 5000, end: 5900 })
  // Passive and empty segments write nothing.
  expect(await range(`(data "\\aa")`)).toEqual(NOTHING)
  expect(await range(`(data "\\aa")${segment(64, 0)}${segment(5000, 1)}`)).toEqual({
    start: 5000,
    end: 5001,
  })
})

test("leaves the range unknown when the bytes instantiation writes are not provable", async () => {
  const start = await forkable(
    `(func $init (i32.store8 (i32.const 60000) (i32.const 204))) (start $init) ${segment(5000, 1)}`,
  )
  expect(start.range).toBeUndefined()

  const imported = await compileWat(
    "imported-offset.wat",
    `(module (import "env" "base" (global $base i32)) (memory 1) (data (global.get $base) "\\aa"))`,
  )
  expect(activeDataRange(sectionsOf(imported), invalid)).toBeUndefined()

  const { I32Const, I64Const, End, I32Add } = WasmOp
  const { Active, ActiveMemory } = WasmDataSegment
  const data = (...segmentBytes: number[]) =>
    activeDataRange(new Map([[WasmSection.Data, Uint8Array.of(1, ...segmentBytes)]]), invalid)
  expect(data(Active, I32Const, 16, I32Const, 16, I32Add, End, 1, 0xaa)).toBeUndefined()
  expect(data(Active, I64Const, 16, End, 1, 0xaa)).toBeUndefined()
  expect(data(ActiveMemory, 1, I32Const, 16, End, 1, 0xaa)).toBeUndefined()
  expect(data(ActiveMemory + 1, I32Const, 16, End, 1, 0xaa)).toBeUndefined()
  expect(data(ActiveMemory, 0, I32Const, 16, End, 1, 0xaa)).toEqual({ start: 16, end: 17 })
})

test("reads a segment at the top of a 4 GiB memory without wrapping", () => {
  const { I32Const, End } = WasmOp
  const minusOne = 0x7f
  const data = Uint8Array.of(1, WasmDataSegment.Active, I32Const, minusOne, End, 1, 0xaa)
  const range = activeDataRange(new Map([[WasmSection.Data, data]]), invalid)
  expect(range).toEqual({ start: 2 ** 32 - 1, end: 2 ** 32 })
})
