/** What the build writes into a packed program: how to get back what it was, and for which kernel it is. */
import { expect, test } from "bun:test"
import { WAFFLIFY_REVISION } from "../../../core/wasi/prepared-receipt.ts"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { companionOf, compile, compileNow } from "../../../kernel/worker/compile.ts"
import { withSection } from "../../../kernel/worker/pack.ts"
import { prepare } from "../../../kernel/worker/prepare/prepare.ts"
import {
  filesBeside,
  PackedError,
  PACK_VERSION,
  packedIn,
  sectionOf,
  strangerProblem,
  versionProblem,
} from "../../../kernel/worker/packed.ts"
import { undone, UNDO_SECTION, undoOf } from "../../../kernel/worker/undo.ts"
import { wantedBy } from "../../../kernel/abi/wanted.ts"
import {
  Cursor,
  HAS_MAXIMUM,
  joined,
  Kind,
  Section,
  u32,
} from "../../../kernel/worker/wasm-code.ts"
import { copiesIn } from "../../../kernel/worker/fork-stack.ts"
import { programCopySuffixes } from "../../../../../tools/program-pack.ts"
import { NONE } from "../../../kernel/tables/layout.ts"
import { APART, sha256Of, packed } from "../packed.ts"
import { RELEASE, WAFFLIFY } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { build, global } from "./module.ts"
import { registerName } from "../../../kernel/worker/prepare/registers.ts"
import { threaded } from "./threaded.ts"

type Bytes = Uint8Array<ArrayBuffer>
const NUMBER = 0
const admission = { admitter: async () => (source: Bytes) => source }
const EMPTY = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
const released = (id: string): Promise<Bytes> => Bun.file(`${RELEASE}/${id}.wasm`).bytes()

// The list

/** A program with a section of these bytes, and the same with two of them replaced, one gone and three more. */
const PROGRAM = withSection(EMPTY, "x", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
const CONTENT = PROGRAM.length - 8
const PIECES = [
  PROGRAM.subarray(0, CONTENT + 1),
  new Uint8Array([20, 30]),
  PROGRAM.subarray(CONTENT + 3, CONTENT + 5),
  PROGRAM.subarray(CONTENT + 6),
  new Uint8Array([90, 91]),
]
const CHANGED = (() => {
  const bytes = joined(PIECES)
  // The section has one byte more now.
  bytes[EMPTY.length + 1]!++
  return bytes
})()
const LIST = undoOf(PROGRAM, PIECES)
const withList = (list: ArrayLike<number>): Bytes =>
  withSection(CHANGED, UNDO_SECTION, new Uint8Array(list))

test("the list gets back what was replaced, taken out and added", () => {
  const back = undone(withSection(withList(LIST), "y", new Uint8Array([1])))
  const expected = PROGRAM.slice()
  expected[EMPTY.length + 1]!++
  expect(back).toEqual(expected)
  expect(LIST.length).toBeLessThan(3 * 4 + 3 + 1)
})
test("a program of which nothing changed has a list with one entry", () => {
  const list = undoOf(PROGRAM, [PROGRAM])
  expect(Array.from(list)).toEqual([PROGRAM.length, 0, 0])
  expect(undone(withSection(PROGRAM, UNDO_SECTION, list))).toEqual(PROGRAM)
})
test("a list with a wrong place or length is refused", () => {
  const { length } = CHANGED
  const endless = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1]
  const lists: Readonly<Record<string, readonly number[]>> = {
    "nothing in it": [],
    "it ends too early": [length - 1, 0, 0],
    "it goes on behind the program": [length + 1, 0, 0],
    "it skips more than there is": [length - 1, 2, 0],
    "both together are too much": [length, 0, 0, 1, 0, 0],
    "more bytes than it has": [length, 0, 5, 1, 2],
    "the largest number": u32(0xffff_ffff).concat(0, 0),
    "the largest number of bytes": [length, 0].concat(u32(0xffff_ffff)),
    "a number that never ends": endless,
    "a number that is cut off": [0x80],
    "an entry that is cut off": [length, 0],
    "something behind the last entry": [length, 0, 0, 7],
  }
  for (const [what, list] of Object.entries(lists))
    expect(() => undone(withList(list)), what).toThrow("is broken")
  expect(() => undone(CHANGED), "no list").toThrow("is broken")
})
for (const cut of [1, 2, 3])
  test(`a real list without its last ${cut} bytes is refused`, () => {
    expect(() => undone(withList(LIST.slice(0, -cut)))).toThrow("is broken")
  })
test("bytes that are no program end with an error, wherever they stop", () => {
  const header = new Uint8Array(1000)
  header.set(EMPTY)
  // A section without an end: its size is one.
  const open = new Uint8Array(1000).fill(0xff, EMPTY.length)
  open.set(EMPTY)
  for (const bytes of [new Uint8Array(1000), new Uint8Array(1001), header, open])
    expect(() => undone(bytes)).toThrow()
  for (const cut of [1, 4, EMPTY.length + 2]) expect(() => undone(EMPTY.slice(0, cut))).toThrow()
})
test("a number that its bytes don't end is no number, however it is read", () => {
  for (const read of ["u32", "i32", "skip", "name"] as const)
    for (const bytes of [[], [0x80], [0xff, 0xff]]) {
      const cursor = new Cursor(new Uint8Array(bytes))
      expect(() => cursor[read](), `${read} of ${bytes}`).toThrow("a number without an end")
    }
  const long = new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0])
  for (const read of ["u32", "i32"] as const)
    expect(() => new Cursor(long)[read](), read).toThrow("a number without an end")
  // One of 64 bits has more bytes.
  const cursor = new Cursor(long)
  cursor.skip()
  expect(cursor.at).toBe(long.length)
  expect(new Cursor(new Uint8Array(u32(0xffff_ffff))).u32()).toBe(0xffff_ffff)
  const lowest = new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x78])
  expect(new Cursor(lowest).i32()).toBe(-(2 ** 31))
})
testReleased("copies that a page makes of a packed program are those of the build", async () => {
  const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
  const numbersIn = (file: Bytes): readonly number[] => copiesIn(new WebAssembly.Module(file))
  for (const id of ["bash", "git"]) {
    const program = await released(id)
    const files = await Promise.all(
      programCopySuffixes.map((suffix) => Bun.file(`${RELEASE}/${id}${suffix}`).bytes()),
    )
    const known = files.map((file) => ({ bytes: file.length, sha256: sha256Of(file) }))
    expect(packedIn(program).fork?.copies).toEqual(known)
    expect(filesBeside(program)).toBe(files.length)
    const source = undone(program)
    const all = companionOf(source, (from) => synthesize(from).bytes)
    expect(numbersIn(all)).toEqual(files.flatMap(numbersIn).toSorted((a, b) => a - b))
    const again = await packed(id, source, { ...APART, usual: numbersIn(files[0]!) })
    expect(packedIn(again.bytes).fork?.copies).toEqual(known)
    expect(sha256Of(undone(again.bytes))).toBe(sha256Of(source))
  }
})

// Its memory

const [PAGES, MOST] = [40, 200] as const
/** The limits of a memory that threads share, which always has a maximum. */
const SHARED = 2 | HAS_MAXIMUM
const small = (most?: number): Bytes =>
  build({ functions: [{ export: "_start", code: [] }], pages: PAGES, most })
/** Whether the engine lets a memory of this size and maximum in. */
const takes = (module: WebAssembly.Module, limits: WebAssembly.MemoryDescriptor): boolean => {
  try {
    new WebAssembly.Instance(module, { env: { memory: new WebAssembly.Memory(limits) } })
    return true
  } catch (error) {
    if (error instanceof WebAssembly.LinkError) return false
    throw error
  }
}
for (const most of [MOST, undefined])
  test(`a packed program gets the memory it asks for, ${most ? "with" : "without"} a maximum`, async () => {
    const source = small(most)
    const { bytes } = await packed("small", source)
    const { module, outside } = await compile(NUMBER, bytes, admission)
    expect(outside).toEqual({ initial: PAGES, maximum: most })
    expect((await compile(NUMBER, source, admission)).outside).toEqual(outside)
    expect(compileNow(NUMBER, bytes, undefined).outside).toEqual(outside)
    expect(takes(module, outside!)).toBe(true)
    expect(takes(module, { initial: PAGES - 1, maximum: MOST })).toBe(false)
    expect(takes(module, { initial: PAGES, maximum: MOST + 1 })).toBe(!most)
  })
testReleased("the engine gets the file of a packed program as it is", async () => {
  for (const id of ["cat", "bash"]) {
    const bytes = await released(id)
    const before = sha256Of(bytes)
    const { module, outside, first } = await compile(NUMBER, bytes, admission)
    expect(sha256Of(bytes)).toBe(before)
    expect(outside!.initial).toBe(first.pages)
    const [memory] = WebAssembly.Module.imports(module)
    expect(memory).toEqual({ module: "env", name: "memory", kind: "memory" })
    expect(WebAssembly.Module.imports(new WebAssembly.Module(bytes))[0]).toEqual(memory)
    // The kernel would look for a call of that name otherwise, and the two ends of a lane number the calls.
    const calls = wantedBy(module).map(({ name }) => name)
    expect(calls).toContain("fd_write")
    expect(calls).not.toContain("memory")
  }
})
const shared = (): Bytes =>
  build({
    functions: [{ export: "_start", code: [] }],
    pages: PAGES,
    most: MOST,
    shared: true,
  })
test("a program with threads keeps the import of its shared memory", async () => {
  const { bytes } = await packed("shared", shared())
  const program = await compile(NUMBER, bytes, admission)
  expect([program.shared, program.outside]).toEqual([true, undefined])
})
test("a packed program whose memory is not as the build writes it is refused", async () => {
  const about = packedIn((await packed("small", small(MOST))).bytes)
  const marked = (module: Bytes, pages: number = PAGES): Bytes => {
    const [name, content] = sectionOf({ ...about, first: { ...about.first, pages } })
    return withSection(module, name, new TextEncoder().encode(content))
  }
  const { bytes: right } = prepare(small(MOST))
  expect((await compile(NUMBER, marked(right), admission)).outside!.initial).toBe(PAGES)
  const call = { module: "a", name: "b", params: [], results: [] }
  // What comes behind it reads like the limits of a memory of that size: the number of its type, and the length of the next name.
  const memoryCall = { ...call, module: "env", name: "memory" }
  const likeLimits = [memoryCall, { ...call, module: "m".repeat(PAGES) }]
  const other = right.with(Buffer.from(right).indexOf("memory"), "M".charCodeAt(0))
  const wrong: Readonly<Record<string, Bytes>> = {
    "it says that it is smaller": marked(right, PAGES - 1),
    "it says that it is larger": marked(right, PAGES + 1),
    "it has a memory itself": marked(small(MOST)),
    "and imports something else": marked(build({ imports: [call], functions: [{ code: [] }] })),
    "and imports a function of that name": marked(
      build({ imports: likeLimits, functions: [{ code: [] }] }),
    ),
    "its memory has another name": marked(other),
    "it is shared": marked(shared()),
  }
  for (const [what, bytes] of Object.entries(wrong)) {
    expect(WebAssembly.validate(bytes), what).toBe(true)
    await expect(compile(NUMBER, bytes, admission), what).rejects.toThrow("another memory")
    expect(() => compileNow(NUMBER, bytes, undefined), what).toThrow("another memory")
  }
})
/** The import of its shared memory, so that nobody shares it. */
function unshared(source: Bytes): Bytes {
  const bytes = source.slice()
  const flags = bytes.findIndex((byte, at) => byte === SHARED && bytes[at - 1] === Kind.MEMORY)
  bytes[flags] = HAS_MAXIMUM
  return bytes
}
test("nobody gets a memory for an import that only looks like that of the build", async () => {
  const bytes = unshared(shared())
  expect(takes(new WebAssembly.Module(bytes), { initial: PAGES, maximum: MOST })).toBe(true)
  for (const id of [NUMBER, NONE])
    for (const source of [bytes, prepare(small(MOST)).bytes])
      await expect(compile(id, source, admission)).rejects.toThrow("memory that is not shared")
})

// For which kernel it is

/** The same program as another version of the build would mark it. */
function markedAs(bytes: Bytes, what: "version" | "tool", number: number): Bytes {
  const now = what === "version" ? PACK_VERSION : WAFFLIFY_REVISION
  const [from, to] = [now, number].map((value) => `"${what}":${value},`)
  const text = Buffer.from(bytes).toString("latin1")
  const at = text.lastIndexOf(from!)
  if (at < 0 || from!.length !== to!.length) throw new Error("the mark is not there")
  return new Uint8Array(
    Buffer.from(text.slice(0, at) + to + text.slice(at + from!.length), "latin1"),
  )
}
testReleased(
  "a program for another kernel is refused, and the reason says what to do",
  async () => {
    const bytes = await released("dash")
    expect(versionProblem(packedIn(bytes))).toBeUndefined()
    expect(filesBeside(bytes)).toBe(0)
    for (const [what, number] of [
      ["version", PACK_VERSION + 1],
      ["tool", WAFFLIFY_REVISION - 1],
    ] as const) {
      const other = markedAs(bytes, what, number)
      const refused = await compile(NUMBER, other, admission).then(
        String,
        (error: unknown) => error,
      )
      expect(refused).toBeInstanceOf(PackedError)
      expect((refused as Error).message).toMatch(
        /^The program dash was prepared for another version/,
      )
      expect((refused as Error).message).toContain("Build it again")
      expect(() => compileNow(NUMBER, other, undefined)).toThrow(PackedError)
    }
  },
)
testReleased(
  "what a program says about itself means nothing when nobody vouches for it",
  async () => {
    const bytes = await released("dash")
    const other = markedAs(bytes, "version", PACK_VERSION + 1)
    for (const source of [bytes, other]) {
      const refused = await compile(NONE, source, admission).then(String, (error: unknown) => error)
      expect(refused).toBeInstanceOf(WebAssembly.CompileError)
      expect(refused).not.toBeInstanceOf(PackedError)
    }
  },
)
testReleased(
  "a refused stranger that a build has packed says what a person can do, in words of its own",
  async () => {
    const bytes = await released("dash")
    const old = markedAs(bytes, "version", PACK_VERSION + 1)
    expect(strangerProblem(old)).toContain("another version")
    expect(strangerProblem(bytes)).toContain("no receipt")
    for (const text of [old, bytes].map(strangerProblem)) expect(text).not.toContain("dash")
  },
)
test("a refused file that only ends like a packed one, or doesn't, has no such reason", () => {
  const last = new TextEncoder().encode('{"waffle":"prepared"}')
  const nothing = withSection(EMPTY, "waffle.start", last)
  const files = [
    last,
    joined([EMPTY, last]),
    withSection(EMPTY, "other", last),
    withSection(EMPTY, "waffle.start.", last),
    EMPTY,
    // Its last section ends one byte too early, so that a next one begins with the last byte, and one byte too late.
    joined([EMPTY, [Section.CUSTOM, last.length - 1], last]),
    nothing.with(EMPTY.length + 1, nothing[EMPTY.length + 1]! + 1),
  ]
  for (const file of files) expect(strangerProblem(file)).toBeUndefined()
  expect(strangerProblem(nothing)).toContain("another version")
})
/** The same bytes for the same seed. Every other one is small, so that many are sizes that fit. */
function randomBytes(seed: number): Uint8Array {
  let state = seed
  return new Uint8Array(1 + (seed % 40)).map(() => {
    state = Math.imul(state ^ (state >>> 13), 0x5bd1e995) + 0x6d2b79f5
    const byte = (state >>> 16) & 0xff
    return state & 1 ? byte : byte & 0xf
  })
}
test("whatever a short file has before that end, the kernel has an answer", () => {
  const end = new TextEncoder().encode('"waffle":"prepared"}')
  const right = withSection(
    EMPTY,
    "waffle.start",
    new TextEncoder().encode('{"waffle":"prepared"}'),
  )
  for (let seed = 0; seed < 5000; seed++) {
    const bytes = randomBytes(seed)
    expect(strangerProblem(joined([EMPTY, bytes, end])), `seed ${seed}`).toBeUndefined()
    const changed = right.with(EMPTY.length + (seed % 16), bytes[0]!)
    expect([undefined, strangerProblem(right)], `seed ${seed}`).toContain(strangerProblem(changed))
  }
})
test("nobody looks for the reason behind more sections than a compiler writes", () => {
  const last = new TextEncoder().encode('{"waffle":"prepared"}')
  // An empty section has two bytes, and both are 0.
  const after = (sections: number): Bytes =>
    withSection(joined([EMPTY, new Uint8Array(2 * sections)]), "waffle.start", last)
  expect(strangerProblem(after(999))).toContain("another version")
  expect(strangerProblem(after(1000))).toBeUndefined()
})

test("private global exports reach the compiler but stay out of the packed file", async () => {
  const source = threaded({ main: [], thread: [], globals: [global(42)] })
  const { bytes } = await packed("registers", source)
  const before = sha256Of(bytes)
  const hasRegister = (module: WebAssembly.Module) =>
    WebAssembly.Module.exports(module).some(({ name }) => name === registerName(0))
  expect(hasRegister(new WebAssembly.Module(bytes))).toBe(false)
  for (const input of [source, bytes]) {
    const sync = compileNow(NUMBER, input, undefined)
    const asyncResult = await compile(NUMBER, input, admission)
    for (const compiled of [sync, asyncResult]) {
      expect(compiled.registers).toBe(1)
      expect(hasRegister(compiled.module)).toBe(true)
    }
  }
  expect(sha256Of(bytes)).toBe(before)
})
