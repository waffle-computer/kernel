/** Programs that no compiler made: what the page counts for them is what they have, also while they are read and compiled. */
import { expect, test } from "bun:test"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { admitted } from "../../../kernel/worker/admission/admitted.ts"
import type { Admission } from "../../../kernel/worker/compile.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { MemoryBudget, type MemoryLimits } from "../../../kernel/worker/memory-budget.ts"
import { type Image, PAGE } from "../../../kernel/worker/program.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { HEADER_BYTES, I32, Kind, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { bootReleased } from "../check.ts"
import { Kernel, kernelLayout, newMemory, OpenFlag, ROOT_INO } from "../core.ts"
import { testReleased } from "../program-tests.ts"
import {
  build,
  call,
  constant,
  DROP,
  global,
  instanceOf,
  memoryAt,
  padded,
  type Shape,
} from "./module.ts"

type Bytes = Uint8Array<ArrayBuffer>
const MIB = 1 << 20
const LIMITS: MemoryLimits = { pages: 6144, spare: 2048, small: 256 }
const MANY = 100_000
const SHARED = 3

const YIELD = {
  module: "wasi_snapshot_preview1",
  name: "sched_yield",
  params: [],
  results: [I32],
}
const SHAPES: Readonly<Record<string, Shape>> = {
  "one of each section": {
    imports: [YIELD],
    functions: [
      { export: "_start", locals: [I32], code: [Op.BLOCK, VOID].concat(call(0), DROP, Op.END) },
      { params: [I32], results: [I32], code: [Op.LOCAL_GET, 0].concat(Op.MEMORY_GROW, 0) },
    ],
    pages: 40,
    most: 200,
    table: 3,
    elements: [1],
    globals: [global(7)],
    data: [{ at: 1024, bytes: new Uint8Array([1, 2, 3]) }],
    exports: [["other", Kind.GLOBAL, 0]],
  },
  "data without an address": {
    functions: [{ export: "_start", code: [] }],
    pages: 300,
    data: [{ bytes: new Uint8Array([1, 2]) }, { at: 8, bytes: new Uint8Array([3]) }],
  },
}
/** How many pages the kernel believes that a program begins with, how many it has, and how many it may have. */
function pagesOf(source: Bytes): readonly [number, number, number | undefined] {
  const prepared = admitted(source, rewriteInterruptsOwned, false)
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {}
  for (const { module: from, name } of WebAssembly.Module.imports(
    new WebAssembly.Module(prepared.bytes),
  ))
    (imports[from] ??= {})[name] = () => 0
  // The engine takes only a memory that has the maximum of the import too.
  const { memory } = instanceOf(prepared, imports).exports
  const pages = (memory as WebAssembly.Memory).buffer.byteLength / PAGE
  return [prepared.first.pages, pages, prepared.outside?.maximum]
}

for (const [name, shape] of Object.entries(SHAPES))
  test(`it knows how large a memory is however the module writes its numbers: ${name}`, () => {
    const source = build(shape)
    const wrong: string[] = []
    let valid = 0
    for (let at = HEADER_BYTES; at < source.length; at++) {
      const bytes = padded(source, at)
      if (!bytes || !WebAssembly.validate(bytes)) continue
      valid++
      const [believed, has, most] = pagesOf(bytes)
      if (believed !== shape.pages || has !== shape.pages || most !== shape.most)
        wrong.push(`byte ${at}: believes ${believed}, has ${has}, may have ${most}`)
    }
    expect(wrong).toEqual([])
    expect(valid).toBeGreaterThan(10)
  })
test("a program that brings a shared memory does not start, however it writes that", () => {
  const source = build(SHAPES["one of each section"]!)
  const twice = padded(source, memoryAt(source))!
  source[memoryAt(source) + 1] = SHARED
  twice[memoryAt(twice) + 2] = SHARED
  for (const bytes of [source, twice]) {
    expect(WebAssembly.validate(bytes)).toBe(true)
    expect(() => pagesOf(bytes)).toThrow("a shared memory")
  }
})
test("a program may have as much data in pieces as an engine lets it", () => {
  const data = Array.from({ length: MANY }, (_, at) => ({ at, bytes: new Uint8Array([at]) }))
  const source = build({ functions: [{ export: "_start", code: [] }], pages: 2, data })
  const { first } = admitted(source, rewriteInterruptsOwned, false)
  expect([first.from, first.length >= MANY]).toEqual([0, true])
  expect(first.bytes.subarray(0, MANY)).toEqual(Uint8Array.from({ length: MANY }, (_, at) => at))
})

const budget = (checked: boolean): { readonly kernel: Kernel; readonly budget: MemoryBudget } => {
  const at = kernelLayout({})
  const kernel = new Kernel(newMemory(at), at, 0)
  return { kernel, budget: new MemoryBudget(kernel, () => {}, LIMITS, checked) }
}
/** An instance of which only the size counts. */
const withPages = (pages: number): Image =>
  ({ place: { guest: { bytes: { length: pages * PAGE } } } }) as unknown as Image
test("an instance whose memory is not as large as it was counted is not used", () => {
  const { kernel, budget: counted } = budget(false)
  expect(() => counted.made(1, () => withPages(8192))).toThrow(WebAssembly.CompileError)
  expect(kernel.memoryHeld()).toBe(0)
  counted.made(9, () => withPages(9))
  expect(kernel.memoryHeld()).toBe(9)
})
test("without room no memory is made", () => {
  const { kernel, budget: counted } = budget(true)
  let made = 0
  const make = (): Image => withPages(++made)
  expect(() => counted.made(LIMITS.pages, make)).toThrow(RangeError)
  expect([made, kernel.memoryHeld()]).toEqual([0, 0])
})
test("the checked build notices when a Worker gives back more than it had", () => {
  const { budget: counted } = budget(true)
  counted.count(3)
  counted.count(-3)
  expect(() => counted.count(-1)).toThrow("have -1 pages")
})
test("what is held for a file counts until it is given back once", () => {
  const { kernel, budget: counted } = budget(true)
  const held = counted.hold(1000 * PAGE + 1)!
  expect(kernel.memoryHeld()).toBe(1000)
  expect(counted.hold(LIMITS.pages * PAGE)).toBeUndefined()
  held.back()
  held.back()
  expect(kernel.memoryHeld()).toBe(0)
})

const EXIT = {
  module: "wasi_snapshot_preview1",
  name: "proc_exit",
  params: [I32],
  results: [],
}
const ends = (more: Partial<Shape>): Bytes =>
  build({
    imports: [EXIT],
    functions: [{ code: constant(0).concat(call(0)), export: "_start" }],
    ...more,
  })
async function withFiles(
  memory: MemoryLimits,
  files: Readonly<Record<string, Bytes>>,
  away?: Admission["away"],
): Promise<SuspendHost> {
  const host = await bootReleased({ memory, away, checked: true, diagnostic: () => {} })
  host.files.makeDirs("/work")
  for (const [name, bytes] of Object.entries(files))
    await host.files.put(`/work/${name}`, bytes, 0o755)
  return host
}
const started = async (host: SuspendHost, name: string): Promise<string> =>
  (await sh(host, `/work/${name} 2>&1; echo $?`)).out
/** Once nothing runs, only the instances that are kept count. */
const isRight = ({ kernel, slots }: SuspendHost): void =>
  expect(kernel.memoryHeld()).toBe(slots.held)

testReleased(
  "a program gives back what was counted for it, however it writes the size of its memory",
  async () => {
    const usual = ends({ pages: 1000 })
    const host = await withFiles(LIMITS, { usual, other: padded(usual, memoryAt(usual))! })
    for (const name of ["usual", "other", "other", "usual"]) {
      expect(await started(host, name)).toBe("0\n")
      isRight(host)
    }
  },
  60_000,
)
testReleased("a program gets its memory only when the page has counted it", async () => {
  const memory = { pages: LIMITS.pages, spare: 0, small: LIMITS.small }
  const host = await bootReleased({ memory, checked: true })
  const clear = async (): Promise<number> =>
    (await sh(host, "", { argv: ["/usr/bin/clear"] })).status
  expect(await clear()).toBe(0)
  const program = host.programOf(host.image.entries.findIndex(({ name }) => name === "clear"))
  const { initial, maximum } = program.outside!
  let made = 0
  program.outside = {
    // Only who makes a memory asks for its size.
    get initial() {
      made++
      return initial
    },
    maximum,
  }
  host.slots.makeRoom()
  memory.pages = initial - 1
  expect(await clear()).not.toBe(0)
  expect(host.counters.starved).toBeGreaterThan(0)
  expect(made).toBe(0)
  isRight(host)
  memory.pages = initial
  expect(await clear()).toBe(0)
  expect(made).toBe(1)
  isRight(host)
})
/** Make the file of a program as long as this, without anything in it. */
function lengthen({ files }: SuspendHost, name: string, bytes: number): void {
  const handle = files.open(ROOT_INO, `/work/${name}`, OpenFlag.WRITE, 0)
  expect(files.truncate(handle, bytes)).toBe(0)
  files.close(handle)
}
const NO_ROOM = "Out of memory"
testReleased(
  "a file that is longer than any engine compiles, or than there is room for, is not read",
  async () => {
    const empty = ends({}).slice(0, HEADER_BYTES)
    // There is room for this one.
    const large = await withFiles({ pages: 1 << 17, spare: 256, small: 256 }, { huge: empty })
    lengthen(large, "huge", 1024 * MIB + 1)
    expect(await started(large, "huge")).toContain(NO_ROOM)
    isRight(large)

    const small = await withFiles(LIMITS, { sparse: empty })
    lengthen(small, "sparse", 700 * MIB)
    expect(await started(small, "sparse")).toContain(NO_ROOM)
    isRight(small)
  },
  60_000,
)
testReleased(
  "the bytes of a program count while it is compiled, and no longer",
  async () => {
    const good = ends({ customs: [["filler", new Uint8Array(4 * MIB)]] })
    const bad = good.slice()
    bad[HEADER_BYTES] = 0xff
    const held: number[] = []
    const host = await withFiles(LIMITS, { good, bad }, async (source, checked) => {
      held.push(host.kernel.memoryHeld() - host.slots.held)
      return admitted(source, rewriteInterruptsOwned, checked)
    })
    expect(await started(host, "good")).toBe("0\n")
    isRight(host)
    expect(await started(host, "bad")).not.toBe("0\n")
    isRight(host)
    expect(held.length).toBe(2)
    for (const pages of held) expect(pages).toBeGreaterThanOrEqual((4 * MIB) / PAGE)
  },
  60_000,
)
