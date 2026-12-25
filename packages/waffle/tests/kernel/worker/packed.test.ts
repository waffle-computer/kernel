/** What the build writes into a packed program: how to get back what it was, and for which kernel it is. */
import { expect, test } from "bun:test"
import { WAFFLIFY_REVISION } from "../../../core/wasi/prepared-receipt.ts"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { companionOf, compile, compileNow } from "../../../kernel/worker/compile.ts"
import { withSection } from "../../../kernel/worker/pack.ts"
import {
  filesBeside,
  FORK_SECTION,
  PackedError,
  PACK_VERSION,
  packedIn,
  strangerProblem,
  versionProblem,
} from "../../../kernel/worker/packed.ts"
import { undone, UNDO_SECTION, undoOf } from "../../../kernel/worker/undo.ts"
import { joined, u32 } from "../../../kernel/worker/wasm-code.ts"
import { NONE } from "../core.ts"
import { APART, buildOf, type ForkList, packed } from "../packed.ts"
import { RELEASE, WAFFLIFY } from "../places.ts"
import { testReleased } from "../program-tests.ts"

type Bytes = Uint8Array<ArrayBuffer>
const NUMBER = 0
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
testReleased("copies that a page makes of a packed program are those of the build", async () => {
  const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
  const copiesOf = (program: Uint8Array): string =>
    buildOf(companionOf(program, (from) => synthesize(from).bytes))
  for (const id of ["dash", "bash"]) {
    const program = await released(id)
    const list = (await Bun.file(`${import.meta.dir}/fork-lists/${id}.json`).json()) as ForkList
    const { bytes, copies } = await packed(id, program, { ...APART, list })
    expect(filesBeside(bytes)).toBe(copies.length)
    const back = undone(bytes)
    expect(buildOf(back)).toBe(list.build)
    expect(copiesOf(back)).toBe(copiesOf(program))
  }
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
const admission = { admitter: async () => (source: Bytes) => source }

testReleased(
  "a program for another kernel is refused, and the reason says what to do",
  async () => {
    const { bytes } = await packed("dash", await released("dash"))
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
    const { bytes } = await packed("dash", await released("dash"))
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
    const { bytes } = await packed("dash", await released("dash"))
    const error = new WebAssembly.CompileError("refused")
    const old = markedAs(bytes, "version", PACK_VERSION + 1)
    expect(strangerProblem(old, error)).toContain("another version")
    expect(strangerProblem(bytes, error)).toContain("no receipt")
    for (const text of [old, bytes].map((source) => strangerProblem(source, error)))
      expect(text).not.toContain("dash")
    // It may work the next time.
    expect(strangerProblem(bytes, new RangeError("no memory"))).toBeUndefined()
  },
)
test("a refused file that only ends like a packed one, or doesn't, has no such reason", () => {
  const error = new WebAssembly.CompileError("refused")
  const last = new TextEncoder().encode('{"waffle":"prepared"}')
  const files = [last, joined([EMPTY, last]), withSection(EMPTY, "other", last), EMPTY]
  for (const file of files) expect(strangerProblem(file, error)).toBeUndefined()
  const nothing = withSection(EMPTY, "waffle.start", last)
  expect(strangerProblem(nothing, error)).toContain("another version")
})
test("the copies inside a program are no file beside it", () => {
  const fork = { files: 1, stackPointer: 0, started: 0, setMode: 0 }
  const about = JSON.stringify({ fork })
  const start = new TextEncoder().encode(about)
  const beside = withSection(EMPTY, "waffle.start", start)
  const inside = withSection(withSection(EMPTY, FORK_SECTION, EMPTY), "waffle.start", start)
  expect([beside, inside].map(filesBeside)).toEqual([1, 0])
})
