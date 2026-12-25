/** A core and a library as text, for whatever a test wants to put into them. */
import { HEADER_BYTES, name, Section, u32 } from "../../../kernel/worker/wasm-code.ts"
import { compileWat } from "../../fixtures/compile-wat.ts"

/** The parts of the section "dylink.0". */
enum Dylink {
  MEMORY_INFO = 1,
  IMPORT_INFO = 4,
}
const WEAK = 0x11
export interface Needs {
  readonly memory?: number
  readonly table?: number
  /** Functions that it can do without. */
  readonly weak?: readonly string[]
}
/** Exports `a`, `b` and `c`, which add 100, 200 and 300. */
export const coreText = (more = "", elements = "(elem (i32.const 1) func $a)"): string => `(module
  (type $plain (func)) (type $one (func (param i32) (result i32)))
  (import "host" "check" (func $check))
  (import "host" "tell" (func $tell (param i32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 10 funcref)
  (global (export "__stack_pointer") (mut i32) (i32.const 65536))
  (global $five i32 (i32.const 5))
  (func (export "reserve") (param i32 i32) (result i32) (i32.const 1024))
  (func $a (export "a") (type $one) (i32.add (local.get 0) (i32.const 100)))
  (func $b (export "b") (type $one) (i32.add (local.get 0) (i32.const 200)))
  (func $c (export "c") (type $one) (i32.add (local.get 0) (i32.const 300)))
  ${elements}
  ${more}
  (func (export "prepare"))
  (func (export "_start"))
  (func (export "check") (call $check))
  (func (export "tell") (param i32) (call $tell (local.get 0))))`
/** `$memory` and `$entries` are where its memory and its part of the table begin. */
export const libraryText = (body: string, more = ""): string => `(module
  (type $plain (func)) (type $one (func (param i32) (result i32)))
  (import "env" "check" (func $check))
  (import "env" "tell" (func $tell (param i32)))
  (import "env" "memory" (memory 0))
  (import "env" "__indirect_function_table" (table 0 funcref))
  (import "env" "__memory_base" (global $memory i32))
  (import "env" "__table_base" (global $entries i32))
  ${more}
  (func (export "construct") (call $check) ${body}))`

export const compiled = (text: string): Promise<Uint8Array<ArrayBuffer>> =>
  compileWat("part.wat", text)
export async function library(text: string, needs: Needs = {}): Promise<Uint8Array<ArrayBuffer>> {
  const { memory = 0, table = 0, weak = [] } = needs
  const part = (id: Dylink, content: readonly number[]): number[] =>
    [id as number].concat(u32(content.length), content)
  const info = part(Dylink.MEMORY_INFO, u32(memory).concat(0, u32(table), 0))
  const records = weak.flatMap((field) => name("env").concat(name(field), WEAK))
  const imports = weak.length > 0 ? part(Dylink.IMPORT_INFO, u32(weak.length).concat(records)) : []
  const content = name("dylink.0").concat(info, imports)
  const module = await compiled(text)
  return new Uint8Array(
    Array.from(module.subarray(0, HEADER_BYTES)).concat(
      Section.CUSTOM,
      u32(content.length),
      content,
      Array.from(module.subarray(HEADER_BYTES)),
    ),
  )
}
export const many = (count: number, text: (index: number) => string): string =>
  Array.from({ length: count }, (_, index) => text(index)).join("\n")
