/**
 * What the build does with a prepared program, so that no page has to: everything that `compile.ts` would do before the
 * first start, and the copies of functions that a forked process goes on in.
 *
 * The copies come in two files if the build knows which functions are on the stack when the program usually forks. The
 * first has those, and the second all others. `fork-stack.ts` looks at the stack before each fork, so a function that is
 * missing in the first file costs a request and never gives a wrong child. Few copies are part of the program itself.
 */
import { ClosureKind, extractRewindMap } from "../../interrupt/rewind-map.ts"
import { forkPartsOf } from "./compile.ts"
import { COPY_NAME } from "./fork-stack.ts"
import { FORK_SECTION, sectionOf } from "./packed.ts"
import { inPieces, prepareCompanion } from "./prepare/prepare.ts"
import { rewriteCode } from "./prepare/rewrite-code.ts"
import { Module } from "./prepare/wasm-module.ts"
import { undone, UNDO_SECTION, undoOf } from "./undo.ts"
import { Cursor, HEADER_BYTES, joined, name as named, Section, sections, u32 } from "./wasm-code.ts"

type Bytes = Uint8Array<ArrayBuffer>
/** The part of Wafflify that writes copies: those of these functions or, with `others`, those of all others. */
export type CopyMaker = (
  program: Bytes,
  functions: readonly number[],
  others: boolean,
) => Uint8Array
export interface PackOptions {
  /** What the file is called without its ending. */
  readonly id: string
  /** The SHA-256 of some bytes, as text. The program has that of each of its files of copies, and a page takes no others. */
  readonly hash: (bytes: Bytes) => string
  /** The functions that are usually on the stack in a fork, by their place in the program's `RewindMap.closures`. */
  readonly usual?: readonly number[] | undefined
  /** Whether the program asks at each step if its turn is over. Only tests want that. */
  readonly checked?: boolean
  /** Up to this size the copies are inside the program, all of them. */
  readonly insideBytes?: number
}
export interface PackedProgram {
  readonly bytes: Bytes
  /** The files of copies, or what is inside the program. Empty for one that never forks. */
  readonly copies: readonly Bytes[]
  readonly isInside: boolean
}
/** So that a small shell needs no second download. `dash` has 48 KB of copies, or 17 KB with gzip. */
const INSIDE_BYTES = 128 * 1024
/** The section with the names of functions, and the part of it that has them. */
const NAMES = "name"
const FUNCTION_NAMES = 1
const encoder = new TextEncoder()

/** Throws for a program that the kernel cannot run. */
export function pack(program: Bytes, copy: CopyMaker, options: PackOptions): PackedProgram {
  const { id, hash, usual = [], checked = false, insideBytes = INSIDE_BYTES } = options
  const { pieces, first, again, shared, long } = inPieces(program, checked)
  const bytes = joined(pieces)
  const { pages, most, from, length } = first
  const parts = forkPartsOf(new WebAssembly.Module(bytes), program)
  const about = { id, first: { pages, most, from, length }, again, shared, long }
  if (!parts)
    return { bytes: withAbout(bytes, { ...about, fork: undefined }), copies: [], isInside: false }
  const all = copy(program, [], true)
  const isInside = all.length <= insideBytes
  const isInTwo =
    !isInside &&
    usual.length > 0 &&
    usual.length < forkable(program).filter(({ isCopied }) => isCopied).length
  const made = isInTwo ? [false, true].map((others) => copy(program, usual, others)) : [all]
  const copies = made.map((module) => withNames(prepareCompanion(module)))
  const whole = isInside ? withSection(bytes, FORK_SECTION, copies[0]!) : withUndo(program, pieces)
  const { stackPointer, started, setMode } = parts
  const files = isInside ? [] : copies
  const known = files.map((file) => ({ bytes: file.length, sha256: hash(file) }))
  const fork = { stackPointer, started, setMode, copies: known }
  return { bytes: withAbout(whole, { ...about, fork }), copies, isInside }
}
/** A function that can be on the stack when the program forks. */
export interface Forkable {
  readonly index: number
  /** Whether it needs a copy that isn't in the program already. */
  readonly isCopied: boolean
}
/** All of them in a program that forks. `PackOptions.usual` names them by their place in this list. */
export const forkable = (program: Uint8Array): readonly Forkable[] =>
  extractRewindMap(program).closures.map(({ finalFuncIdx, kind }) => ({
    index: finalFuncIdx,
    isCopied: kind.kind === ClosureKind.Lazy,
  }))
/** The numbers of the tables that a program makes larger. */
export function growingTables(program: Uint8Array): ReadonlySet<number> {
  const module = new Module(program)
  const code = module.part(Section.CODE)
  if (!code) return new Set()
  return rewriteCode(module, code, { replace: () => undefined }).growing
}
/** A page that can't get the files of copies makes them itself, from the program as it was. */
function withUndo(program: Bytes, pieces: readonly Uint8Array[]): Bytes {
  const whole = withSection(joined(pieces), UNDO_SECTION, undoOf(program, pieces))
  const back = undone(whole)
  if (back.length !== program.length || back.some((byte, at) => byte !== program[at]))
    throw new Error("the packed program does not become again what it was")
  return whole
}
function withAbout(bytes: Uint8Array, about: Parameters<typeof sectionOf>[0]): Bytes {
  const [section, text] = sectionOf(about)
  return withSection(bytes, section, encoder.encode(text))
}
export function withSection(bytes: Uint8Array, name: string, content: Uint8Array): Bytes {
  const title = named(name)
  return joined([
    bytes,
    [Section.CUSTOM].concat(u32(title.length + content.length), title),
    content,
  ])
}
/** Gives all functions of a module the same name, which a stack trace shows. */
function withNames(companion: Bytes): Bytes {
  const parts = sections(companion)
  const own = parts.find(({ id }) => id === Section.FUNCTION)
  const imported = WebAssembly.Module.imports(new WebAssembly.Module(companion)).filter(
    ({ kind }) => kind === "function",
  ).length
  const count = imported + (own ? new Cursor(companion, own.from).u32() : 0)
  const names = u32(count).concat(
    Array.from({ length: count }, (_, at) => u32(at).concat(named(COPY_NAME))).flat(),
  )
  const kept = parts.filter(
    ({ id, from }) => id !== Section.CUSTOM || new Cursor(companion, from).name() !== NAMES,
  )
  const chunks = kept.flatMap(({ id, from, end }): ArrayLike<number>[] => [
    [id].concat(u32(end - from)),
    companion.subarray(from, end),
  ])
  return withSection(
    joined([companion.subarray(0, HEADER_BYTES) as ArrayLike<number>].concat(chunks)),
    NAMES,
    new Uint8Array([FUNCTION_NAMES].concat(u32(names.length), names)),
  )
}
