/** One module of a core and its libraries, run as the engine runs it. */
import { expect, test } from "bun:test"
import { mergeLinked } from "../../../kernel/linking/merge.ts"
import type { OutsideMemory } from "../../../kernel/worker/first-memory.ts"
import { prepare } from "../../../kernel/worker/prepare/prepare.ts"
import { Section, sections } from "../../../kernel/worker/wasm-code.ts"
import { source as groupMember } from "../../fixtures/link-initialization.ts"
import { core, coreMember, FILL, library, member } from "./members.ts"

const RESERVE = "reserve"
const PAGE = 65536
const STACK = PAGE
/** The kind of a small section, and its length. */
const SECTION_HEAD = 2
type Merged = Uint8Array<ArrayBuffer>

const merged = (main = core(), libraries = [library()]): Promise<Merged> =>
  mergeLinked({
    core: coreMember(main),
    libraries: libraries.map((source, index) => member(`library ${index}`, source)),
    reserve: RESERVE,
  })
/** Runs it, and answers all numbers that it told. A prepared program wants its memory from here. */
function told(bytes: Merged, times = 1, memory?: OutsideMemory): number[] {
  const numbers: number[] = []
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    host: { check: () => {}, tell: (number: number) => void numbers.push(number) },
    other: { ask: (number: number) => number + 1000 },
    runtime_proc: { signal: () => 0 },
    ...(memory && { env: { memory: new WebAssembly.Memory(memory) } }),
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

test("a core and a library are one module with one memory, one table and one stack", async () => {
  // `reserve` is in no table, so it gets an entry behind all others.
  expect(told(await merged())).toEqual(run.begins.concat(run.library(1024, 3, 5), run.ends))
})
test("the module imports only functions of the kernel, and exports what its core does", async () => {
  const module = new WebAssembly.Module(await merged())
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
test("a library calls a function of the kernel that its core does not know", async () => {
  const numbers = run.library(1024, 3, 5)
  // The third function that it calls is this one here.
  numbers[10] = 1004
  expect(told(await merged(core(), [library({ asks: "ask" })]))).toEqual(
    run.begins.concat(numbers, run.ends),
  )
})
test("two libraries have their own memory and table, and one address for each function", async () => {
  const bytes = await merged(core({ grows: true }), [library(), library()])
  const second = run.library(1024 + 32, 5, 7)
  expect(told(bytes)).toEqual(
    run.begins.concat(run.library(1024, 3, 7), [32, 16], second, run.ends),
  )
})
test("a second start in the same instance is like the first, once the kernel has prepared it", async () => {
  const { bytes, again, outside } = prepare(await merged())
  expect(again).toBe(true)
  const once = told(bytes, 1, outside)
  expect(told(bytes, 2, outside)).toEqual(once.concat(once))
})
test("a table with a maximum still has the room that the core may use itself", async () => {
  const module = new WebAssembly.Module(await merged(core({ most: 4 })))
  const { exports } = new WebAssembly.Instance(module, {
    host: { check: () => {}, tell: () => {} },
  })
  const table = exports.__indirect_function_table as WebAssembly.Table
  // Three of the core, two of the library, and the one for `reserve`.
  expect([table.length, table.grow(1), table.length]).toEqual([6, 6, 7])
  expect(() => table.grow(1)).toThrow(RangeError)
})
test("the core's own exports are what they were, also when the libraries bring functions of the host", async () => {
  for (const asks of [undefined, "ask"]) {
    const module = new WebAssembly.Module(await merged(core(), [library({ asks })]))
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
test("when the core has a function of the same name, a library calls that one", async () => {
  const numbers = run.library(1024, 3, 5)
  // Its address, what it answers directly, and in a block.
  numbers.splice(6, 1, 1)
  numbers.splice(9, 1, 8)
  numbers.splice(11, 1, 12)
  expect(told(await merged(core({ triples: true })))).toEqual(run.begins.concat(numbers, [100, 42]))
})
test("a library that puts its data into the memory itself does so before its constructors", async () => {
  const source = member("library", library({ fills: true }), {
    initializeMemory: ["fill", "__wasm_apply_data_relocs"],
  })
  const plan = { core: coreMember(core()), libraries: [source], reserve: RESERVE }
  const bytes = await mergeLinked(plan)
  expect(told(bytes)).toEqual(run.begins.concat(run.library(1024, 3, 5), run.ends))
})
test("a library finds its memory empty, also when the core has used it before", async () => {
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(await merged()), {
    host: { check: () => {}, tell: () => {} },
  })
  const [begins, length] = [1024, 32]
  // One byte more, which is the core's.
  const bytes = new Uint8Array((exports.memory as WebAssembly.Memory).buffer, begins, length + 1)
  bytes.fill(255)
  const start = exports._start as () => void
  start()
  // Its text, the address of its `triple` and that of its text. It has put nothing anywhere else.
  const own = [0, 0, 0, 0].concat([97, 98, 99, 0], [4, 0, 0, 0], [4, 4, 0, 0])
  const rest = Array.from({ length: length - own.length }, () => 0)
  expect(Array.from(bytes)).toEqual(own.concat(rest, 255))
})
test("a library's start function runs once its data may be there, and before all that the plan names", async () => {
  const bytes = await merged(core(), [library({ fills: true, start: FILL })])
  expect(told(bytes)).toEqual(run.begins.concat(run.library(1024, 3, 5), run.ends))
  await expect(merged(core(), [library({ start: 9 })])).rejects.toThrow(
    "the start function is missing",
  )
})
test("a library gets its part of the table where it wants it", async () => {
  const bytes = await merged(core(), [library({ tableAlignment: 3 })])
  expect(told(bytes)).toEqual(run.begins.concat(run.library(1024, 8, 10), run.ends))
})
for (const shared of [0, PAGE])
  test(`an address of the core that can't be one is refused: ${shared}`, async () => {
    await expect(merged(core({ shared }))).rejects.toThrow(
      "GOT.mem.shared address is outside core memory",
    )
  })
for (const [what, reserves] of [
  ["no memory", 0],
  ["memory that is not aligned", 1032],
  ["memory that ends outside", PAGE - 16],
] as const)
  test(`the program ends when its core gives the library ${what}`, async () => {
    const bytes = await merged(core({ reserves }))
    expect(() => told(bytes)).toThrow(WebAssembly.RuntimeError)
  })
test("a program that forks is refused", async () => {
  await expect(merged(core({ forks: true }))).rejects.toThrow(
    "link core: a program with libraries cannot fork",
  )
  for (const asks of ["fork_reserve", "fork_call"])
    await expect(merged(core(), [library({ asks })])).rejects.toThrow(
      "link library 0: a program with libraries cannot fork",
    )
})
test("a part that is cut off anywhere is refused", async () => {
  const cuts = (whole: Merged): Merged[] =>
    Array.from(whole, (_, length) => whole.slice(0, length)).filter(
      // Without the last custom sections it is still whole.
      (cut) => !WebAssembly.validate(cut),
    )
  for (const cut of cuts(core())) await expect(merged(cut)).rejects.toThrow("link core: ")
  for (const fills of [false, true])
    for (const cut of cuts(library({ fills })))
      await expect(merged(core(), [cut])).rejects.toThrow("link library 0: ")
})
test("a library without its data is refused, and does not take the data of the next one", async () => {
  const whole = library({ fills: true, start: FILL })
  const data = sections(whole).find(({ id }) => id === Section.DATA)!
  const cut = whole.slice(0, data.from - SECTION_HEAD)
  await expect(merged(core(), [cut, whole])).rejects.toThrow("link library 0: ")
})
test("a core that is made for a memory group is refused", async () => {
  await expect(mergeLinked(groupMember())).rejects.toThrow("runs only in a memory group")
})
test("a library that needs something its core does not have is refused by name", async () => {
  const plan = { core: coreMember(core()), libraries: [], reserve: "missing" }
  await expect(mergeLinked(plan)).rejects.toThrow("link core: exports no function missing")
})
