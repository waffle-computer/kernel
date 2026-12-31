/** The kernel finds the memory that a program imports, whatever stands before it. */
import { expect, test } from "bun:test"
import { importedMemory, Module } from "../../../kernel/worker/prepare/wasm-module.ts"
import { FUNCREF, I32, Kind, name, Section, u32 } from "../../../kernel/worker/wasm-code.ts"

const WASM = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
const HANDLER_TYPE = [0x60, 0, 0]
/** A reference to a function of type 0: one that can be null, and one that can't. Both have a byte more than `FUNCREF`. */
const NULLABLE = [0x63, 0]
const PRESENT = [0x64, 0]
const [CONSTANT, NO_MAXIMUM, SHARED_WITH_MAXIMUM] = [0, 0, 3]
const [INITIAL, MOST] = [2, 5]

const section = (id: Section, entries: readonly (readonly number[])[]): number[] => {
  const body = u32(entries.length).concat(entries.flat())
  return [id as number].concat(u32(body.length), body)
}
const imported = (kind: Kind, about: readonly number[]): number[] =>
  name("env").concat(name("it"), kind, about)

const BEFORE: Readonly<Record<string, readonly number[]>> = {
  function: imported(Kind.FUNCTION, [0]),
  table: imported(Kind.TABLE, [FUNCREF, NO_MAXIMUM, 1]),
  "table of typed references": imported(Kind.TABLE, NULLABLE.concat(NO_MAXIMUM, 1)),
  global: imported(Kind.GLOBAL, [I32, CONSTANT]),
  "global with a typed reference": imported(Kind.GLOBAL, NULLABLE.concat(CONSTANT)),
  "global with a typed reference that is never null": imported(
    Kind.GLOBAL,
    PRESENT.concat(CONSTANT),
  ),
  tag: imported(Kind.TAG, [0, 0]),
}
for (const [what, before] of Object.entries(BEFORE))
  test(`the memory behind a ${what}`, () => {
    const memory = imported(Kind.MEMORY, [SHARED_WITH_MAXIMUM, INITIAL, MOST])
    const bytes = new Uint8Array(
      WASM.concat(section(Section.TYPE, [HANDLER_TYPE]), section(Section.IMPORT, [before, memory])),
    )
    expect(WebAssembly.validate(bytes)).toBe(true)
    expect(importedMemory(new Module(bytes))).toMatchObject({
      flags: SHARED_WITH_MAXIMUM,
      initial: INITIAL,
      most: MOST,
    })
  })
