/** What the build writes into a packed program: how to get back what it was, and for which kernel it is. */
import { expect, test } from "bun:test"
import { WAFFLIFY_REVISION } from "../../../core/wasi/prepared-receipt.ts"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { companionOf, compile, compileNow } from "../../../kernel/worker/compile.ts"
import { withSection } from "../../../kernel/worker/pack.ts"
import {
  filesBeside,
  OtherVersion,
  PACK_VERSION,
  packedIn,
  versionProblem,
} from "../../../kernel/worker/packed.ts"
import { undone, UNDO_SECTION, undoOf } from "../../../kernel/worker/undo.ts"
import { Cursor, joined, u32 } from "../../../kernel/worker/wasm-code.ts"
import { NONE } from "../core.ts"
import { APART, sha256Of, type ForkList, packed } from "../packed.ts"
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
  const copiesOf = (program: Uint8Array): string =>
    sha256Of(companionOf(program, (from) => synthesize(from).bytes))
  for (const id of ["dash", "bash"]) {
    const program = await released(id)
    const list = (await Bun.file(`${import.meta.dir}/fork-lists/${id}.json`).json()) as ForkList
    const { bytes, copies } = await packed(id, program, { ...APART, list })
    const known = copies.map((file) => ({ bytes: file.length, sha256: sha256Of(file) }))
    expect(packedIn(bytes).fork?.copies).toEqual(known)
    expect(filesBeside(bytes)).toBe(copies.length)
    const back = undone(bytes)
    expect(sha256Of(back)).toBe(list.build)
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
      expect(refused).toBeInstanceOf(OtherVersion)
      expect((refused as Error).message).toMatch(
        /^The program dash was prepared for another version/,
      )
      expect((refused as Error).message).toContain("Build it again")
      expect(() => compileNow(NUMBER, other, undefined)).toThrow(OtherVersion)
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
      expect(refused).not.toBeInstanceOf(OtherVersion)
    }
  },
)
