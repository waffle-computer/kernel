/** Whether a number of the kernel's tables can differ between Rust and TypeScript without anybody noticing. */
import { expect, test } from "bun:test"
import { MAX_STRING, MAX_STRINGS } from "../../../kernel/abi/exec-request.ts"
import type * as lane from "../../../kernel/lane/layout.ts"
import type { Shape } from "../../../kernel/lane/shapes.ts"
import {
  kernelTables,
  LIMITS,
  RUST,
  staleKernelTables,
  writtenTwice,
} from "../../../tooling/kernel-tables.ts"
import { BEHIND_LANES, NUMBERS, type Numbers, RustType } from "../../../tooling/kernel-numbers.ts"

const table = (
  values: Readonly<Record<string, unknown>>,
  more: Partial<Numbers> = {},
): Numbers => ({
  name: "proc",
  type: RustType.I32,
  scale: 1,
  values,
  ...more,
})
const versionOf = (
  numbers: readonly Numbers[],
  behindLanes?: readonly unknown[],
): string | undefined =>
  /VERSION: i32 = (-?\d+)/.exec(kernelTables(numbers, behindLanes).get(RUST)!)?.[1]

test("Rust and the header for C have the numbers of TypeScript", async () => {
  expect(await staleKernelTables()).toEqual([])
})
test("the header for C names the limits that the kernel checks", async () => {
  const defined = (await Bun.file(LIMITS).text()).matchAll(/^#define (\w+) (\d+)$/gm)
  expect(Array.from(defined, ([, name, value]) => [name, Number(value)])).toEqual([
    ["WAFFLE_ARG_MAX", MAX_STRINGS],
    ["WAFFLE_ARG_STRING_MAX", MAX_STRING],
  ])
})
test("every changed number changes the version of the tables", () => {
  const [first, ...rest] = NUMBERS as [Numbers, ...Numbers[]]
  const [name, value] = Object.entries(first.values).find(
    (entry): entry is [string, number] => typeof entry[1] === "number",
  )!
  // So far that no other name has that word.
  const changed = { ...first, values: { ...first.values, [name]: value + 1_000 } }
  expect(versionOf([changed as Numbers].concat(rest))).not.toBe(versionOf(NUMBERS))
})
test("swapping the two owner words in stat invalidates the tables version", () => {
  const swapped = NUMBERS.map((row) => {
    if (row.name !== "found") return row
    const { UID, GID } = row.values
    return { ...row, values: { ...row.values, UID: GID, GID: UID } }
  })
  expect(versionOf(swapped)).not.toBe(versionOf(NUMBERS))
})
test("a changed word of a lane, or an import with another shape, changes it too", () => {
  const [words, always, shapes] = BEHIND_LANES as [typeof lane, unknown, [string, Shape][]]
  const [[name, shape], ...others] = shapes as [[string, Shape], ...[string, Shape][]]
  const wider = { ...shape, wide: shape.wide.concat(true) }
  const changed = [
    [{ ...words, L: { ...words.L, Reply: words.L.Result } }, always, shapes],
    [words, always, [[name, wider], ...others]],
  ]
  const versions = changed.map((behindLanes) => versionOf(NUMBERS, behindLanes))
  expect(new Set(versions.concat(versionOf(NUMBERS))).size).toBe(3)
})
test("fields of a row become bytes, and names become Rust's", () => {
  const rust = kernelTables([table({ JobValue: 15 }, { type: RustType.U32, scale: 4 })]).get(RUST)
  expect(rust).toContain("pub mod proc {\n    pub const JOB_VALUE: u32 = 60;\n}")
})
test("states become an enum with Rust's names, and errnos keep those of C", () => {
  const states = table({ FREE: 0, PipeRead: 3 }, { name: "FileKind", type: RustType.ENUM })
  expect(kernelTables([states]).get(RUST)).toContain(
    "crate::numbered! { FileKind\n    Free = 0,\n    PipeRead = 3,\n}",
  )
  const errnos = table({ ENOENT: 44 }, { name: "Errno", type: RustType.ENUM, hasNamesOfC: true })
  expect(kernelTables([errnos]).get(RUST)).toContain("    ENOENT = 44,\n")
})
test("a number that Rust could not hold, or two with one name, stop the build", () => {
  expect(() => kernelTables([table({ Half: 0.5 })])).toThrow("HALF is 0.5")
  expect(() => kernelTables([table({ Large: 2 ** 31 })])).toThrow("LARGE is 2147483648")
  expect(() => kernelTables([table({ FileHint: 1, FILE_HINT: 2 })])).toThrow("two numbers")
  // An enum that takes a number from a file which a bundler has not read yet.
  expect(() => kernelTables([table({ Next: undefined })])).toThrow("Next is no number")
})
test("two names for one word of a row stop the build, unless the list says that they share it", () => {
  const row = (values: Readonly<Record<string, number>>, shared: Numbers["shared"] = []) => [
    table(values, { type: RustType.U32, scale: 4, shared }),
  ]
  const both = { Wake: 1, App: 67, AfterMask: 67 }
  expect(() => kernelTables(row(both))).toThrow("proc: AfterMask and App are both word 67")
  expect(kernelTables(row(both, [["App", "AfterMask"]])).get(RUST)).toContain(
    "AFTER_MASK: u32 = 268;",
  )
  // A third name is a new one, and a list that is too long would let the next two pass.
  expect(() => kernelTables(row({ ...both, Late: 67 }, [["App", "AfterMask"]]))).toThrow("Late")
  expect(() => kernelTables(row({ App: 67, AfterMask: 68 }, [["App", "AfterMask"]]))).toThrow(
    "are not one word any more",
  )
})
test("a number that Rust writes down once more is found", () => {
  const rust = [
    "const WOULD_BLOCK: i32 = -0x1_0000;",
    "    pub const NO_HANG: i32 = 1;",
    "const PIPE_BUF: u32 = 4096;",
    "const TRIES: u32 = 64;",
    "const NONE: i32 = kernel::NONE;",
  ].join("\n")
  expect(writtenTwice(rust)).toEqual([
    "WOULD_BLOCK is kernel::WOULD_BLOCK",
    "NO_HANG is wait_option::NOHANG",
    "PIPE_BUF is kernel::PIPE_BUF",
  ])
})
