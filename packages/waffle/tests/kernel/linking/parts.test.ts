/** What a core and its libraries may be like, written as text: the order of their stages, their names, and the ends of the stack. */
import { expect, test } from "bun:test"
import { linkedSource } from "../../../kernel/linking/linked-source.ts"
import { mergeLinked } from "../../../kernel/linking/merge.ts"
import { HEADER_BYTES, name, Section, u32 } from "../../../kernel/worker/wasm-code.ts"
import type { LinkMemberSource } from "../../../link/index.ts"
import { compileWat } from "../../fixtures/compile-wat.ts"
import { core, coreMember, library, member } from "./members.ts"

const RESERVE = "reserve"
const RELOCATE = "__wasm_apply_data_relocs"
const PAGE = 65536
/** What is told, and when. The numbers of a library come after its own ten. */
enum Told {
  FILL = 1,
  RELOCATE,
  CONSTRUCT,
  RESERVE = 7,
  PROGRAM = 9,
}
const never = new AbortController().signal

/** Its memory stage brings `*`, and its constructor tells what is there. */
const CORE = ({ high = PAGE, more = "" } = {}): string => `(module
  (import "host" "check" (func $check))
  (import "host" "tell" (func $tell (param i32)))
  (memory (export "memory") 1)
  (table (export "__indirect_function_table") 1 funcref)
  (global (export "__stack_pointer") (mut i32) (i32.const ${high}))
  (global (export "__stack_low") i32 (i32.const 0))
  (global (export "__stack_high") i32 (i32.const ${high}))
  (global $next (mut i32) (i32.const 1024))
  (func (export "check") (call $check))
  (func (export "${RESERVE}") (param i32 i32) (result i32)
    (call $tell (i32.const ${Told.RESERVE}))
    (global.get $next)
    (global.set $next (i32.add (global.get $next) (i32.const 64))))
  (func (export "fill")
    (memory.init $text (i32.const 100) (i32.const 0) (i32.const 1))
    (call $tell (i32.const ${Told.FILL})))
  (func (export "construct")
    (call $tell (i32.const ${Told.CONSTRUCT}))
    (call $tell (i32.load8_u (i32.const 100))))
  (func (export "_start") (call $tell (i32.const ${Told.PROGRAM})))
  (data $text "*")
  ${more})`

/** Every library has one byte. */
const LIBRARY = (more: string): string => `(module
  (import "env" "check" (func $check))
  (import "host" "tell" (func $tell (param i32)))
  (import "env" "memory" (memory 1))
  (import "env" "__indirect_function_table" (table 0 funcref))
  (import "env" "__memory_base" (global $at i32))
  ${more})`
const relocates = (tens: number): string =>
  `(func (export "${RELOCATE}") (call $tell (i32.const ${tens + Told.RELOCATE})))`
const constructs = (tens: number): string => `(func (export "construct")
    (call $tell (i32.const ${tens + Told.CONSTRUCT}))
    (call $tell (i32.load8_u (global.get $at))))`
/** The engine itself would copy its data. */
const FILLED = LIBRARY(`${relocates(10)} ${constructs(10)} (data (global.get $at) "A")`)
/** It copies its data in a stage. */
const FILLS = LIBRARY(`${relocates(20)} ${constructs(20)}
  (func (export "fill")
    (memory.init $text (global.get $at) (i32.const 0) (i32.const 1))
    (call $tell (i32.const ${20 + Told.FILL})))
  (data $text "B")`)

async function coreOf(wat: string, more: Partial<LinkMemberSource> = {}) {
  const checkpoint = { module: "host", name: "check" }
  const stages = { initializeMemory: ["fill"], initialize: ["construct"] }
  return member("core", await compileWat("core", wat), { checkpoint, ...stages, ...more })
}
async function libraryOf(id: string, wat: string, more: Partial<LinkMemberSource> = {}) {
  const bytes = await compileWat(id, wat)
  // One byte of memory, and nothing in the table.
  const memory = name("dylink.0").concat(1, 4, 1, 0, 0, 0)
  const head = [Section.CUSTOM as number].concat(u32(memory.length), memory)
  const whole = new Uint8Array(bytes.length + head.length)
  whole.set(bytes.subarray(0, HEADER_BYTES))
  whole.set(head, HEADER_BYTES)
  whole.set(bytes.subarray(HEADER_BYTES), HEADER_BYTES + head.length)
  return member(id, whole, more)
}
async function told(
  main: LinkMemberSource,
  libraries: readonly LinkMemberSource[],
  more = {},
): Promise<number[]> {
  const numbers: number[] = []
  const merged = await mergeLinked({ core: main, libraries, reserve: RESERVE })
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(merged), {
    host: { check: () => {}, tell: (number: number) => void numbers.push(number) },
    ...more,
  })
  ;(exports._start as () => void)()
  return numbers
}
/** What the core tells before its first library has any memory. */
const BEGINS = [Told.FILL, Told.CONSTRUCT, 42]
/** A library that the engine fills, from the call for its memory on. */
const FIRST = [Told.RESERVE, 10 + Told.RELOCATE, 10 + Told.CONSTRUCT, 65]

test("the core is whole before a library gets memory, and each library is whole before the next one", async () => {
  const main = await coreOf(CORE())
  const fills = { initializeMemory: ["fill", RELOCATE] }
  const libraries = [await libraryOf("filled", FILLED), await libraryOf("fills", FILLS, fills)]
  const second = [Told.RESERVE, 20 + Told.FILL, 20 + Told.RELOCATE, 20 + Told.CONSTRUCT, 66]
  expect(await told(main, libraries)).toEqual(BEGINS.concat(FIRST, second, Told.PROGRAM))
})
test("addresses are put into the data once, also when the plan names that itself", async () => {
  const main = await coreOf(CORE())
  const named = await libraryOf("filled", FILLED, { initializeMemory: [RELOCATE] })
  expect(await told(main, [named])).toEqual(BEGINS.concat(FIRST, Told.PROGRAM))
})

const ENDS = LIBRARY(`
  (import "GOT.mem" "__stack_low" (global $low (mut i32)))
  (import "GOT.mem" "__stack_high" (global $high (mut i32)))
  (func (export "construct") (call $tell (global.get $low)) (call $tell (global.get $high)))`)
test("the ends of the stack may be the ends of the memory", async () => {
  const ends = await libraryOf("ends", ENDS)
  const seen = await told(await coreOf(CORE()), [ends])
  expect(seen).toEqual(BEGINS.concat(Told.RESERVE, 0, PAGE, Told.PROGRAM))
  const outside = await coreOf(CORE({ high: PAGE + 1 }))
  await expect(told(outside, [ends])).rejects.toThrow(
    "GOT.mem.__stack_high address is outside core memory",
  )
})

// For the engine the mark is a character of the name, but `TextDecoder` leaves it out when nobody says otherwise.
const MARK = "\uFEFF"
const MARKED = "\\ef\\bb\\bf"
test("a function of the kernel whose name begins with a byte order mark keeps it", async () => {
  const wat = LIBRARY(`(import "${MARKED}env" "${MARKED}ask" (func $ask (param i32) (result i32)))
    (func (export "construct") (call $tell (call $ask (i32.const 10))))`)
  const host = { [`${MARK}env`]: { [`${MARK}ask`]: (number: number) => number + 100 } }
  const seen = await told(await coreOf(CORE()), [await libraryOf("marked", wat)], host)
  expect(seen).toEqual(BEGINS.concat(Told.RESERVE, 110, Told.PROGRAM))
})
const adds = (field: string, number: number): string =>
  `(func (export "${field}") (param i32) (result i32) (i32.add (local.get 0) (i32.const ${number})))`
test("a function of the core whose name begins with a mark is another one than without it", async () => {
  const main = await coreOf(CORE({ more: adds("add", 1) + adds(`${MARKED}add`, 2) }))
  const wat = LIBRARY(`(import "env" "${MARKED}add" (func $marked (param i32) (result i32)))
    (import "env" "add" (func $plain (param i32) (result i32)))
    (func (export "construct")
      (call $tell (call $marked (i32.const 10)))
      (call $tell (call $plain (i32.const 10))))`)
  const seen = await told(main, [await libraryOf("marked", wat)])
  expect(seen).toEqual(BEGINS.concat(Told.RESERVE, 12, 11, Told.PROGRAM))
})

/** The same bytes in the middle of a larger buffer. */
function within(bytes: Uint8Array, buffer: ArrayBufferLike): Uint8Array {
  const view = new Uint8Array(buffer, OFFSET, bytes.length)
  view.set(bytes)
  return view
}
const OFFSET = 11
const parts = (place: (bytes: Uint8Array) => Uint8Array) => ({
  core: coreMember(place(core())),
  libraries: [member("library", place(library()))],
  reserve: RESERVE,
})
const usual = (): Promise<Uint8Array<ArrayBuffer>> => mergeLinked(parts((bytes) => bytes))
/** The same parts, each in a buffer of its own that somebody can still change. */
function placed(memory: typeof ArrayBuffer | typeof SharedArrayBuffer) {
  const views: Uint8Array[] = []
  const plan = parts((bytes) => {
    const view = within(bytes, new memory(bytes.length + 2 * OFFSET))
    views.push(view)
    return view
  })
  return { plan, views }
}

for (const [what, memory] of [
  ["a larger buffer", ArrayBuffer],
  ["shared memory", SharedArrayBuffer],
] as const)
  test(`a part may lie in the middle of ${what}`, async () => {
    const { plan, views } = placed(memory)
    expect(await mergeLinked(plan)).toEqual(await usual())
    const load = linkedSource(plan)
    for (const view of views) view.fill(0)
    expect(await load(never)).toEqual(await usual())
  })
test("a part in shared memory is copied before anything else is done with it", async () => {
  const { plan, views } = placed(SharedArrayBuffer)
  const merging = mergeLinked(plan)
  // The last byte of both is only data. With another one they are still modules, so without a copy the join ends too.
  for (const view of views) view.fill(0, view.length - 1)
  expect(await merging).toEqual(await usual())
})

test("a plan that the app changes after it has registered the program makes no difference", async () => {
  const { core: main, libraries, reserve } = parts((bytes) => bytes)
  const initialize = libraries[0]!.initialize.slice()
  const checkpoint = { ...libraries[0]!.checkpoint }
  const others = [{ ...libraries[0]!, initialize, checkpoint }]
  const load = linkedSource({ core: main, libraries: others, reserve })
  initialize[0] = "absent"
  checkpoint.name = "absent"
  others.length = 0
  expect(await load(never)).toEqual(await usual())
})
