/** Parts that do something else once they are joined, or that are no modules at all. All of them are refused, or joined right. */
import { describe, expect, spyOn, test } from "bun:test"
import { mergeLinked } from "../../../kernel/linking/merge.ts"
import { Cursor, HEADER_BYTES, name, Section, u32 } from "../../../kernel/worker/wasm-code.ts"
import type { LinkMemberSource } from "../../../link/index.ts"
import { compileWat } from "../../fixtures/compile-wat.ts"
import { coreMember, member } from "./members.ts"

/** The parts of the section "dylink.0". */
enum Dylink {
  MEMORY_INFO = 1,
  IMPORT_INFO = 4,
}
const WEAK = 0x11
interface Needs {
  readonly memory?: number
  readonly table?: number
  /** Functions that it can do without. */
  readonly weak?: readonly string[]
}
/** Exports `a`, `b` and `c`, which add 100, 200 and 300. */
const coreText = (more = "", elements = "(elem (i32.const 1) func $a)"): string => `(module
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
const libraryText = (body: string, more = ""): string => `(module
  (type $plain (func)) (type $one (func (param i32) (result i32)))
  (import "env" "check" (func $check))
  (import "env" "tell" (func $tell (param i32)))
  (import "env" "memory" (memory 0))
  (import "env" "__indirect_function_table" (table 0 funcref))
  (import "env" "__memory_base" (global $memory i32))
  (import "env" "__table_base" (global $entries i32))
  ${more}
  (func (export "construct") (call $check) ${body}))`

const compiled = (text: string): Promise<Uint8Array<ArrayBuffer>> => compileWat("part.wat", text)
async function library(text: string, needs: Needs = {}): Promise<Uint8Array<ArrayBuffer>> {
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
const isModule = (bytes: Uint8Array<ArrayBuffer>): boolean => WebAssembly.validate(bytes)
const joined = (core: Uint8Array, ...libraries: readonly LinkMemberSource[]) =>
  mergeLinked({ core: coreMember(core), libraries, reserve: "reserve" })
/** Runs a program of these two, and answers the numbers that it tells. */
async function toldBy(core: Uint8Array, bytes: Uint8Array): Promise<number[]> {
  const told: number[] = []
  const module = new WebAssembly.Module(await joined(core, member("library", bytes)))
  const { exports } = new WebAssembly.Instance(module, {
    host: { check: () => {}, tell: (number: number) => void told.push(number) },
  })
  ;(exports._start as () => void)()
  return told
}

test("a library gets the address of a function whose first entry has another one by then", async () => {
  const elements = "(elem (i32.const 1) func $a $b) (elem (i32.const 1) func $c)"
  const calls = "(call $tell (call_indirect (type $one) (i32.const 1) (global.get $a)))"
  const wants = '(import "GOT.func" "a" (global $a (mut i32)))'
  const [core, bytes] = [
    await compiled(coreText("", elements)),
    await library(libraryText(calls, wants)),
  ]
  expect(await toldBy(core, bytes)).toEqual([101])
})
test("two functions of the kernel with one name stay two when they take something else", async () => {
  const wants = '(import "host" "tell" (func $half (param f64)))'
  const bytes = await library(
    libraryText("(call $half (f64.const 2.5)) (call $tell (i32.const 3))", wants),
  )
  expect(await toldBy(await compiled(coreText()), bytes)).toEqual([2.5, 3])
})
test("a function whose name begins with a byte order mark is another one than without it", async () => {
  const marked = '"\\ef\\bb\\bfa"'
  const other = `(func (export ${marked}) (type $one) (i32.add (local.get 0) (i32.const 400)))`
  const wants = `(import "env" "a" (func $a (type $one))) (import "env" ${marked} (func $marked (type $one)))`
  const calls = "(call $tell (call $a (i32.const 1))) (call $tell (call $marked (i32.const 1)))"
  const bytes = await library(libraryText(calls, wants))
  expect(await toldBy(await compiled(coreText(other)), bytes)).toEqual([101, 401])
})
test("a function with something that the join doesn't know is refused by name", async () => {
  // No text for it: two groups of locals become one of the type `(ref null 1)`, and an instruction that does nothing.
  const [TWO_GROUPS, ONE_REFERENCE] = [
    [2, 1, 0x7d, 1, 0x70],
    [1, 1, 0x63, 1, 0x01],
  ]
  const bytes = await library(libraryText("", "(func (local f32 funcref))"))
  const at = bytes.findIndex((_, from) => TWO_GROUPS.every((byte, i) => bytes[from + i] === byte))
  bytes.set(ONE_REFERENCE, at)
  expect(isModule(bytes)).toBe(true)
  await expect(joined(await compiled(coreText()), member("library", bytes))).rejects.toThrow(
    "link library: cannot prepare the program: a reference to a type of its own",
  )
})
describe("a core whose table can't be told from its file is refused", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    [
      "from a global of its own",
      "(elem (offset (global.get $five)) func $a)",
      "from a place that has to be computed",
    ],
    [
      "from a sum",
      "(elem (offset (i32.add (i32.const 2) (i32.const 3))) func $a)",
      "from a place that has to be computed",
    ],
    [
      "with expressions",
      "(elem (i32.const 1) funcref (ref.func $a) (ref.null func))",
      "with expressions",
    ],
    ["behind its end", "(elem (i32.const 9) func $a $b)", "more entries than its table has"],
  ]
  test.each(cases)("%s", async (_, elements, reason) => {
    const core = await compiled(coreText("", elements))
    expect(isModule(core)).toBe(true)
    await expect(joined(core)).rejects.toThrow(/^link core: /)
    await expect(joined(core)).rejects.toThrow(reason)
  })
})
describe("a library that is no module alone is refused by name", () => {
  const next = libraryText("", '(data "next")')
  const cases: readonly (readonly [string, string, Needs])[] = [
    [
      "its table has a function that isn't there",
      libraryText("", "(elem (offset (global.get $entries)) func 99)"),
      { table: 1 },
    ],
    ["it changes a constant", libraryText("(global.set $memory (i32.const 1234))"), {}],
    [
      "it wants the data of the next one",
      libraryText(
        "(memory.init 1 (global.get $memory) (i32.const 0) (i32.const 4))",
        '(data "own")',
      ),
      { memory: 4 },
    ],
    [
      "it calls a function of a type of the next one",
      libraryText("(call_indirect (type 9) (i32.const 1))"),
      {},
    ],
  ]
  test.each(cases)("%s", async (_, text, needs) => {
    const bytes = await library(text, needs)
    expect(isModule(bytes)).toBe(false)
    const stages = { initializeMemory: ["construct"], initialize: [] }
    const libraries = [
      member("library", bytes, stages),
      member("next", await library(next, { memory: 4 }), stages),
    ]
    await expect(joined(await compiled(coreText()), ...libraries)).rejects.toThrow(
      /^link library: /,
    )
  })
})

/** How often `work` compares one entry of a list, or reads a number of a file. */
async function stepsOf(work: () => Promise<unknown>): Promise<number> {
  const { some, findIndex } = Array.prototype
  const { i32 } = Cursor.prototype
  let steps = 0
  const counted =
    (isIt: (entry: unknown, index: number, all: unknown[]) => unknown) =>
    (entry: unknown, index: number, all: unknown[]): unknown => {
      steps++
      return isIt(entry, index, all)
    }
  const spies = [
    spyOn(Array.prototype, "some").mockImplementation(function (this: unknown[], isIt) {
      return some.call(this, counted(isIt))
    }),
    spyOn(Array.prototype, "findIndex").mockImplementation(function (this: unknown[], isIt) {
      return findIndex.call(this, counted(isIt))
    }),
    spyOn(Cursor.prototype, "i32").mockImplementation(function (this: Cursor) {
      steps++
      return i32.call(this)
    }),
  ]
  try {
    await work()
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
  return steps
}
describe("twice as many names take twice as many steps", () => {
  const FEW = 100
  type Parts = readonly [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>]
  const many = (count: number, text: (index: number) => string): string =>
    Array.from({ length: count }, (_, index) => text(index)).join("\n")
  const cases: readonly (readonly [string, (count: number) => Promise<Parts>])[] = [
    [
      "of functions that the kernel has",
      async (count) => {
        const imports = many(count, (index) => `(import "host" "f${index}" (func))`)
        return [await compiled(coreText()), await library(libraryText("", imports))]
      },
    ],
    [
      "of data in the core",
      async (count) => {
        const has = many(count, (index) => `(global (export "g${index}") i32 (i32.const 64))`)
        const wants = many(count, (index) => `(import "GOT.mem" "g${index}" (global (mut i32)))`)
        return [await compiled(coreText(has)), await library(libraryText("", wants))]
      },
    ],
    [
      "of functions that a library can do without",
      async (count) => {
        const has = many(count, (index) => `(func (export "w${index}"))`)
        const wants = many(count, (index) => `(import "env" "w${index}" (func))`)
        const weak = Array.from({ length: count }, (_, index) => `w${index}`)
        return [await compiled(coreText(has)), await library(libraryText("", wants), { weak })]
      },
    ],
  ]
  test.each(cases)("%s", async (_, partsFor) => {
    const steps: number[] = []
    for (const count of [FEW, 2 * FEW]) {
      const [core, bytes] = await partsFor(count)
      steps.push(await stepsOf(() => joined(core, member("library", bytes))))
    }
    const [few, twice] = steps as [number, number]
    expect(few).toBeGreaterThan(FEW)
    // A search for each name among all others would take four times as many.
    expect(twice).toBeLessThan(3 * few)
  })
})
