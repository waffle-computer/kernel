/** One module of a core and its libraries, run as the engine runs it. */
import { expect, test } from "bun:test"
import { mergeLinked } from "../../../kernel/linking/merge.ts"
import { prepare } from "../../../kernel/worker/prepare.ts"
import { Op, Section, sections } from "../../../kernel/worker/wasm-code.ts"
import { source as groupMember } from "../../fixtures/link-initialization.ts"
import { core, coreMember, FILL, library, member } from "./members.ts"

const RESERVE = "reserve"
const PAGE = 65536
const STACK = PAGE
/** The kind of a small section, and its length. */
const SECTION_HEAD = 2
type Merged = Uint8Array<ArrayBuffer>

const merged = (main = core(), libraries = [library()]): Merged =>
  mergeLinked({
    core: coreMember(main),
    libraries: libraries.map((source, index) => member(`library ${index}`, source)),
    reserve: RESERVE,
  })
/** Runs it, and answers all numbers that it told. */
function told(bytes: Merged, times = 1): number[] {
  const numbers: number[] = []
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    host: { check: () => {}, tell: (number: number) => void numbers.push(number) },
    other: { ask: (number: number) => number + 1000 },
    runtime_proc: { signal: () => 0 },
  })
  for (let run = 0; run < times; run++) (exports._start as () => void)()
  return numbers
}
const run = {
  /** The core's own calls come first, then it is asked for memory: how much, and how aligned. */
  begins: [1, 32, 16],
  /** What the library tells: see `library` in `members.ts`. Its table is behind the core's three entries. */
  library: (base: number, table: number, last: number) =>
    [base, table, STACK, 0x636261, base + 4].concat(1, table + 1, last, 8, 12, 8, 18, 8, 7),
  /** The program calls `triple`, whose address the library has given to it. */
  ends: [100, 63],
}

test("a core and a library are one module with one memory, one table and one stack", () => {
  // `reserve` is in no table, so it gets an entry behind all others.
  expect(told(merged())).toEqual(run.begins.concat(run.library(1024, 3, 5), run.ends))
})
test("the module imports only functions of the kernel, and exports what its core does", () => {
  const module = new WebAssembly.Module(merged())
  expect(
    WebAssembly.Module.imports(module).map(({ module: space, name }) => [space, name]),
  ).toEqual([
    ["host", "check"],
    ["host", "tell"],
  ])
  const names = (of: WebAssembly.Module): string[] =>
    WebAssembly.Module.exports(of).map(({ name }) => name)
  expect(names(module)).toEqual(names(new WebAssembly.Module(core())))
})
test("a library calls a function of the kernel that its core does not know", () => {
  const numbers = run.library(1024, 3, 5)
  // The third function that it calls is this one here.
  numbers[10] = 1004
  expect(told(merged(core(), [library({ asks: "ask" })]))).toEqual(
    run.begins.concat(numbers, run.ends),
  )
})
test("two libraries have their own memory and table, and one address for each function", () => {
  const bytes = merged(core({ grows: true }), [library(), library()])
  const second = run.library(1024 + 32, 5, 7)
  expect(told(bytes)).toEqual(
    run.begins.concat(run.library(1024, 3, 7), [32, 16], second, run.ends),
  )
})
test("a second start in the same instance is like the first, once the kernel has prepared it", () => {
  const { bytes, again } = prepare(merged())
  expect(again).toBe(true)
  const once = told(bytes)
  expect(told(bytes, 2)).toEqual(once.concat(once))
})
test("a table with a maximum still has the room that the core may use itself", () => {
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(merged(core({ most: 4 }))), {
    host: { check: () => {}, tell: () => {} },
  })
  const table = exports.__indirect_function_table as WebAssembly.Table
  // Three of the core, two of the library, and the one for `reserve`.
  expect([table.length, table.grow(1), table.length]).toEqual([6, 6, 7])
  expect(() => table.grow(1)).toThrow(RangeError)
})
test("the core's own exports are what they were, also when the libraries bring functions of the host", () => {
  for (const asks of [undefined, "ask"]) {
    const module = new WebAssembly.Module(merged(core(), [library({ asks })]))
    const { exports } = new WebAssembly.Instance(module, {
      host: { check: () => {}, tell: () => {} },
      other: { ask: () => 0 },
    })
    expect((exports.double as (number: number) => number)(21)).toBe(42)
    // The names of functions go by their numbers, and those are others then.
    const lengths = ["name", "kept"].map((name) =>
      WebAssembly.Module.customSections(module, name).map(({ byteLength }) => byteLength),
    )
    expect(lengths).toEqual([asks ? [] : [0], [3]])
  }
})
test("when the core has a function of the same name, a library calls that one", () => {
  const numbers = run.library(1024, 3, 5)
  // Its address, what it answers directly, and in a block.
  numbers.splice(6, 1, 1)
  numbers.splice(9, 1, 8)
  numbers.splice(11, 1, 12)
  expect(told(merged(core({ triples: true })))).toEqual(run.begins.concat(numbers, [100, 42]))
})
test("a library that puts its data into the memory itself does so before its constructors", () => {
  const source = member("library", library({ fills: true }), {
    initializeMemory: ["fill", "__wasm_apply_data_relocs"],
  })
  const bytes = mergeLinked({ core: coreMember(core()), libraries: [source], reserve: RESERVE })
  expect(told(bytes)).toEqual(run.begins.concat(run.library(1024, 3, 5), run.ends))
})
test("a library's start function runs once its data may be there, and before all that the plan names", () => {
  const bytes = merged(core(), [library({ fills: true, start: FILL })])
  expect(told(bytes)).toEqual(run.begins.concat(run.library(1024, 3, 5), run.ends))
  expect(() => merged(core(), [library({ start: 9 })])).toThrow("the start function is missing")
})
test("a library gets its part of the table where it wants it", () => {
  const bytes = merged(core(), [library({ tableAlignment: 3 })])
  expect(told(bytes)).toEqual(run.begins.concat(run.library(1024, 8, 10), run.ends))
})
for (const shared of [0, PAGE])
  test(`an address of the core that can't be one is refused: ${shared}`, () => {
    expect(() => merged(core({ shared }))).toThrow("GOT.mem.shared address is outside core memory")
  })
for (const [what, reserves] of [
  ["no memory", 0],
  ["memory that is not aligned", 1032],
  ["memory that ends outside", PAGE - 16],
] as const)
  test(`the program ends when its core gives the library ${what}`, () => {
    expect(() => told(merged(core({ reserves })))).toThrow(WebAssembly.RuntimeError)
  })
test("a program that forks is refused", () => {
  expect(() => merged(core({ forks: true }))).toThrow(
    "link core: a program with libraries cannot fork",
  )
  expect(() => merged(core(), [library({ asks: "fork_reserve" })])).toThrow("link library 0: a pro")
})
test("a part that is cut off anywhere never becomes a whole program", () => {
  const cuts = (whole: Merged): Merged[] =>
    Array.from(whole, (_, length) => whole.slice(0, length)).filter(
      // Without the last custom sections it is still whole.
      (cut) => !WebAssembly.validate(cut),
    )
  const isRefused = (join: () => Merged): boolean => {
    try {
      return !WebAssembly.validate(join())
    } catch {
      return true
    }
  }
  for (const cut of cuts(core())) expect(isRefused(() => merged(cut))).toBe(true)
  for (const fills of [false, true])
    for (const cut of cuts(library({ fills })))
      expect(isRefused(() => merged(core(), [cut]))).toBe(true)
})
test("a function that goes on behind the end of the file is refused, and doesn't hold up the page", () => {
  const whole = library()
  const data = sections(whole).find(({ id }) => id === Section.DATA)!
  // Now the code comes last, and ends with a store.
  const code = whole.slice(0, data.from - SECTION_HEAD)
  for (const op of [Op.CALL, Op.GLOBAL_GET, Op.I32_CONST]) {
    const [drop, firstOfTwo] = [0x1a, 0x80]
    code.set([drop, drop, op, firstOfTwo], code.length - 4)
    expect(() => merged(core(), [code])).toThrow(
      "link library 0: cannot prepare the program: the file ends too early",
    )
  }
})
test("a library without its data is refused, and does not take the data of the next one", () => {
  const whole = library({ fills: true, start: FILL })
  const data = sections(whole).find(({ id }) => id === Section.DATA)!
  const cut = whole.slice(0, data.from - SECTION_HEAD)
  expect(() => merged(core(), [cut, whole])).toThrow("a data section that isn't whole")
})
test("a core that is made for a memory group is refused", () => {
  expect(() => mergeLinked(groupMember())).toThrow("runs only in a memory group")
})
test("a library that needs something its core does not have is refused by name", () => {
  const plan = { core: coreMember(core()), libraries: [], reserve: "missing" }
  expect(() => mergeLinked(plan)).toThrow("link core: export missing")
})
