/** No module that the package has offers JavaScript a function which answers with an i64. `forJavaScript` says why. */
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Glob } from "bun"
import { BRIDGE_SECTION, KEEP_MORE, WIDE } from "../../../kernel/abi/module-shape.ts"
import { longOf } from "../../../kernel/core/reply.ts"
import { CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import { EXCHANGE_FILE } from "../../../kernel/shared-memory/exchange/contract.ts"
import { forJavaScript, mustSuitJavaScript } from "../../../scripts/kernel-module.ts"
import {
  WASM_FUNC_TYPE,
  WasmImportKind,
  WasmOp,
  WasmSection,
  WasmValType,
} from "../../../memory/wasm-format.ts"
import { PACKAGE } from "../runner/places.ts"

/** Where the package keeps what a page or a Worker loads. */
const LOADED = "{browser,core,group,interrupt,kernel,link,memory,preview,proc,store,vfs}/**/*.wasm"
const files = Array.from(new Glob(LOADED).scanSync(PACKAGE)).toSorted()
const bytesOf = (file: string): Buffer<ArrayBuffer> => readFileSync(join(PACKAGE, file))

test("all modules of the package are looked at", () => {
  const known = [
    "interrupt/wafflify-prepare.wasm",
    "interrupt/wafflify.wasm",
    `kernel/core/${LANES_FILE}`,
    `kernel/core/${CORE_FILE}`,
    `kernel/core/${EXCHANGE_FILE}`,
  ]
  expect(files).toEqual(expect.arrayContaining(known))
})
test.each(files)("%s answers JavaScript with no i64", (file) => {
  mustSuitJavaScript(file, bytesOf(file))
})
test("nor does the module beside programs", () => {
  const core = new WebAssembly.Module(bytesOf(`kernel/core/${CORE_FILE}`))
  const [bridge] = WebAssembly.Module.customSections(core, BRIDGE_SECTION)
  // In front of it are two bytes that say where its memory is.
  mustSuitJavaScript(BRIDGE_SECTION, new Uint8Array(bridge!, Uint16Array.BYTES_PER_ELEMENT))
})

const { I32, I64 } = WasmValType
const FUNCTION = WasmImportKind.Function
const listed = (...items: readonly (readonly number[])[]): number[] => [
  items.length,
  ...items.flat(),
]
const named = (name: string): number[] => [name.length, ...Buffer.from(name)]
const section = (id: number, body: readonly number[]): number[] => [id, body.length, ...body]
const typeOf = (params: readonly number[], results: readonly number[]): number[] =>
  [WASM_FUNC_TYPE].concat(params.length, params, results.length, results)
/** What every module begins with, and its version. */
const HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
/** One function beside `KEEP_MORE`, which comes from outside. It answers with its first argument. */
function moduleWith(results: readonly number[], answer: readonly number[]): Uint8Array {
  const code = [0, ...answer, WasmOp.End]
  return Uint8Array.of(
    ...HEADER,
    ...section(WasmSection.Type, listed(typeOf([I32], []), typeOf([I64, I32], results))),
    ...section(WasmSection.Import, listed([...named("env"), ...named(KEEP_MORE), FUNCTION, 0])),
    ...section(WasmSection.Function, listed([1])),
    ...section(
      WasmSection.Export,
      listed([...named("first"), FUNCTION, 1], [...named(KEEP_MORE), FUNCTION, 0]),
    ),
    ...section(WasmSection.Code, listed([code.length, ...code])),
  )
}
const ANSWER = [WasmOp.LocalGet, 0]

test("an i64 comes to JavaScript as an i32, and the rest after it", () => {
  const wide = moduleWith([I64], ANSWER)
  expect(() => mustSuitJavaScript("it", wide)).toThrow("it answers with an i64")
  const module = forJavaScript(wide)
  mustSuitJavaScript("it", module)

  const kept: number[] = []
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(module)), {
    env: { [KEEP_MORE]: (more: number) => void kept.push(more >>> 0) },
  })
  const calls = exports as Record<string, (given: bigint, other: number) => number | bigint>
  const given = longOf(-3, 0xffff_fff0)
  expect(calls.first!(given, 1)).toBe(-3)
  expect(kept).toEqual([0xffff_fff0])
  expect(calls[`${WIDE}first`]!(given, 1)).toBe(given)
})
test("a function with an i64 among several answers is only for other modules", () => {
  const several = moduleWith([I32, I64], [WasmOp.I32Const, 1, ...ANSWER])
  expect(() => mustSuitJavaScript("it", several)).toThrow("it answers with an i64")
  const module = forJavaScript(several)
  mustSuitJavaScript("it", module)
  const offered = WebAssembly.Module.exports(new WebAssembly.Module(Uint8Array.from(module)))
  expect(offered.map(({ name }) => name)).toEqual([`${WIDE}first`, KEEP_MORE])
})
test("an i64 among the arguments does no harm", () => {
  const module = moduleWith([I32], [WasmOp.I32Const, 1])
  mustSuitJavaScript("it", module)
  expect(forJavaScript(module)).toBe(module)
})
