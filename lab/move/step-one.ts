/**
 * Makes the programs that step 1 of the plan would release: the same bytes run on main and on the new kernel.
 *
 * It stands in for Wafflify and takes the released programs, with checks only in loops and once on every cycle of calls.
 * `pack.ts` then adds what the new kernel needs. What it adds calls the kernel through tables, and these get first
 * entries here that do the real thing, so that a kernel that knows nothing of them runs the program as before.
 * The copies for forks come from the released program, whose functions have the same numbers. Main gets all copies in
 * one more file.
 *
 * Usage: bun step-one.ts OUT_DIR LISTS [PROGRAM,...]
 */
import { mkdir } from "node:fs/promises"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { ContinuationAbi } from "../../packages/waffle/interrupt/continuation-abi.ts"
import { inspectInitializer } from "../../packages/waffle/interrupt/threaded-initializer.ts"
import { inspectStaticCommand } from "../../packages/waffle/memory/declarations.ts"
import { companionOf, forkFile } from "../combined/compile.ts"
import { ASK, Ask, SIZE_CALLS, SizeCall, START } from "../combined/first-memory.ts"
import { buildOf, type ForkList, packed, usualAndRest } from "../combined/packed.ts"
import { PROGRAMS, WAFFLIFY } from "../combined/places.ts"
import type { ProgramRow } from "../combined/system-image.ts"
import { Atomic, body, Cursor, get, HEADER_BYTES, I32, i32, Kind, name, Op, Section, sections, skipType, u32 } from "../combined/wasm-code.ts"
import { MOST_PAGES } from "../threads/shared-images.ts"
import { fewerChecks } from "./fewer-checks.ts"

type Bytes = Uint8Array<ArrayBuffer>
const FUNCTION_TYPE = 0x60
const ACTIVE_WITH_TABLE = 2
const FUNCTIONS = 0
const NO_LOCALS = 0
const WORD_ALIGNED = 2
const NOTE_BEGINS = "waffle.start{"
/** Main reads this section before the program runs, and the copies in it are for both. */
export const ALL_COPIES = "fork-all"

/** A module as a list of sections, of which some get more entries. */
class Additions {
  private readonly parts: { id: Section; content: Uint8Array }[]
  constructor(private readonly source: Uint8Array) {
    this.parts = sections(source).map(({ id, from, end }) => ({ id, content: source.subarray(from, end) }))
  }
  private at(id: Section): { id: Section; content: Uint8Array } {
    const part = this.parts.find((each) => each.id === id)
    if (!part) throw new Error(`no section ${Section[id]}`)
    return part
  }
  count(id: Section): number {
    return new Cursor(this.at(id).content).u32()
  }
  /** For a section of elements, which belongs there. */
  private insertBeforeCode(id: Section): void {
    const at = this.parts.findIndex((part) => part.id === Section.CODE || part.id === Section.DATA_COUNT)
    this.parts.splice(at, 0, { id, content: new Uint8Array([0]) })
  }
  /** The number of its first new entry within the section. */
  append(id: Section, entries: readonly (readonly number[] | Uint8Array)[]): number {
    if (!this.parts.some((part) => part.id === id)) this.insertBeforeCode(id)
    const part = this.at(id)
    const cursor = new Cursor(part.content)
    const count = cursor.u32()
    part.content = Buffer.concat([new Uint8Array(u32(count + entries.length)), part.content.subarray(cursor.at), ...entries.map((entry) => new Uint8Array(entry))])
    return count
  }
  replace(id: Section, content: Uint8Array): void {
    this.at(id).content = content
  }
  content(id: Section): Uint8Array {
    return this.at(id).content
  }
  get bytes(): Bytes {
    const chunks = this.parts.map(({ id, content }) => Buffer.concat([new Uint8Array([id].concat(u32(content.length))), content]))
    return new Uint8Array(Buffer.concat([this.source.subarray(0, HEADER_BYTES), ...chunks]))
  }
}
const importedFunctions = (bytes: Bytes): number => WebAssembly.Module.imports(new WebAssembly.Module(bytes)).filter(({ kind }) => kind === "function").length
/** Where an export's number is, and the number. */
function exported(content: Uint8Array, wanted: string): { readonly from: number; readonly end: number; readonly index: number } | undefined {
  const cursor = new Cursor(content)
  for (let left = cursor.u32(); left > 0; left--) {
    const isWanted = cursor.name() === wanted
    cursor.byte()
    const from = cursor.at
    const index = cursor.u32()
    if (isWanted) return { from, end: cursor.at, index }
  }
  return undefined
}
interface First {
  readonly slot: number
  readonly parameters: number
  readonly code: readonly number[]
}
const REAL_SIZE = [Op.MEMORY_SIZE, 0]
const REAL_GROW = get(0).concat(Op.MEMORY_GROW, 0)
/** The address, how many, and the offset of the instruction that it stands for. */
const REAL_WAKE = get(0).concat(get(2), Op.I32_ADD, get(1), Op.ATOMIC, Atomic.NOTIFY, WORD_ALIGNED, 0)
const ASKING: readonly First[] = [
  { slot: Ask.PAUSE, parameters: 1, code: [Op.I32_CONST, 0] },
  { slot: Ask.GROW, parameters: 1, code: REAL_GROW.concat(Op.I32_CONST, i32(-1), Op.I32_NE) },
]
const SIZING: readonly First[] = [
  { slot: SizeCall.SIZE, parameters: 0, code: REAL_SIZE },
  { slot: SizeCall.GROW, parameters: 1, code: REAL_GROW },
  { slot: SizeCall.WAKE, parameters: 3, code: REAL_WAKE },
]
/** Gives a table that the kernel fills its first entries, in the order of their places, without a gap. */
function fill(module: Additions, imported: number, table: string, first: readonly First[]): void {
  const { index } = exported(module.content(Section.EXPORT), table)!
  const type = module.append(Section.TYPE, first.map(({ parameters }) => [FUNCTION_TYPE].concat(u32(parameters), new Array(parameters).fill(I32), 1, I32)))
  const func = imported + module.append(Section.FUNCTION, first.map((_, i) => u32(type + i)))
  module.append(Section.CODE, first.map(({ code }) => body([NO_LOCALS].concat(code, Op.END))))
  module.append(Section.ELEMENT, [[ACTIVE_WITH_TABLE].concat(u32(index), Op.I32_CONST, i32(first[0]!.slot), Op.END, FUNCTIONS, u32(first.length), first.flatMap((_, i) => u32(func + i)))])
}
/** Where the start function notes that the memory is filled. Main wants to know it of a program with threads that forks. */
function guardOf(source: Bytes): number | undefined {
  const command = inspectStaticCommand(source, true)
  return command?.thread && command.definitions.has(ContinuationAbi.exports.rewind_thread) ? inspectInitializer(command, command.thread.initialPages).address : undefined
}

/** The program for both kernels. */
function forBoth(ready: Bytes, source: Bytes): Bytes {
  const module = new Additions(ready)
  const imported = importedFunctions(ready)
  const exports = module.content(Section.EXPORT)
  if (exported(exports, ASK)) fill(module, imported, ASK, ASKING)
  if (!exported(exports, SIZE_CALLS)) return module.bytes
  fill(module, imported, SIZE_CALLS, SIZING)
  // Main makes the memory as large as the program says. The new kernel lends one that it has, which may become this large.
  module.replace(Section.IMPORT, withLargestMemory(new Additions(source).content(Section.IMPORT)))
  const start = exported(exports, START)
  if (!start) return module.bytes
  // Main wants the start function itself to be out of reach.
  const type = module.append(Section.TYPE, [[FUNCTION_TYPE, 0, 0]])
  const func = imported + module.append(Section.FUNCTION, [u32(type)])
  module.append(Section.CODE, [body([NO_LOCALS, Op.CALL].concat(u32(start.index), Op.END))])
  module.replace(Section.EXPORT, Buffer.concat([exports.subarray(0, start.from), new Uint8Array(u32(func)), exports.subarray(start.end)]))
  const guard = guardOf(source)
  return guard === undefined ? module.bytes : noted(module.bytes, `"guard":${guard},`)
}
/** The imports, with a memory that may have at least `MOST_PAGES`. An engine refuses a memory that can become larger than the program says. */
function withLargestMemory(content: Uint8Array): Uint8Array {
  const cursor = new Cursor(content)
  for (let left = cursor.u32(); left > 0; left--) {
    cursor.name()
    cursor.name()
    if (cursor.byte() === Kind.FUNCTION) {
      cursor.skip()
      continue
    }
    cursor.byte()
    cursor.skip()
    const from = cursor.at
    const most = Math.max(cursor.u32(), MOST_PAGES)
    return Buffer.concat([content.subarray(0, from), new Uint8Array(u32(most)), content.subarray(cursor.at)])
  }
  throw new Error("no memory among the imports")
}
/** Adds to the note for the kernel, which is the last section. */
function noted(bytes: Bytes, more: string): Bytes {
  const { from, end } = sections(bytes).at(-1)!
  const text = new TextDecoder().decode(bytes.subarray(from, end))
  if (!text.slice(1).startsWith(NOTE_BEGINS)) throw new Error("the note is not the last section")
  const at = 1 + NOTE_BEGINS.length
  const content = new TextEncoder().encode(text.slice(0, at) + more + text.slice(at))
  return new Uint8Array(Buffer.concat([bytes.subarray(0, from - 1 - u32(end - from).length), new Uint8Array([Section.CUSTOM].concat(u32(content.length))), content]))
}
/** A file of copies: programs with threads wake others in it too. */
function copiesForBoth(copies: Bytes, isShared: boolean): Bytes {
  const module = new Additions(copies)
  if (isShared) fill(module, importedFunctions(copies), SIZE_CALLS, SIZING)
  return module.bytes
}

async function make(id: string, out: string, lists: string, synthesize: Awaited<ReturnType<typeof loadWafflifyCompanion>>) {
  const source = await Bun.file(`${PROGRAMS}/${id}.wasm`).bytes()
  const { bytes: thin, functions, kept } = fewerChecks(source)
  const file = Bun.file(`${lists}/${id}.json`)
  const list = (await file.exists()) ? ((await file.json()) as ForkList) : undefined
  if (list && list.build !== buildOf(source)) throw new Error(`the list for ${id} is for another build`)
  const all = (): Bytes => companionOf(source, (whole) => synthesize(whole).bytes)
  const ready = await packed(id, thin, { all, parts: (_, usual) => usualAndRest(source, usual) }, { list: list && { ...list, build: buildOf(thin) } })
  if (ready.note) return { id, note: ready.note }
  const program = forBoth(ready.bytes, source)
  const isShared = exported(new Additions(program).content(Section.EXPORT), SIZE_CALLS) !== undefined
  const copies = ready.copies.map((each) => copiesForBoth(each, isShared))
  await Bun.write(`${out}/${id}.wasm`, program)
  if (!ready.isInside) await Promise.all(copies.map((each, i) => Bun.write(`${out}/${forkFile(id, i)}`, each)))
  if (!ready.isInside && copies.length > 0) await Bun.write(`${out}/${id}.${ALL_COPIES}.wasm`, copiesForBoth(all(), isShared))
  const isValid = [program].concat(copies).every((each) => WebAssembly.validate(each))
  return { id, was: source.length, is: program.length, functions, kept, copies: copies.map(({ length }) => length), isInside: ready.isInside, isValid, sha256: buildOf(program) }
}

if (import.meta.main) {
  const [out, lists, ids] = process.argv.slice(2) as [string, string, string?]
  await mkdir(out, { recursive: true })
  const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
  const { programs, ...rest } = (await Bun.file(`${PROGRAMS}/manifest.json`).json()) as { programs: ProgramRow[] }
  const receipts = (await Bun.file(`${PROGRAMS}/receipts.json`).json()) as Record<string, { output: object }>
  const wanted = programs.filter(({ id }) => !ids || ids.split(",").includes(id))
  const made: Record<string, object> = {}
  for (const { id } of wanted) {
    const done = await make(id, out, lists, synthesize)
    console.log(JSON.stringify(done))
    if ("sha256" in done) made[id] = { ...receipts[id], output: { bytes: done.is, sha256: done.sha256 } }
  }
  await Bun.write(`${out}/receipts.json`, JSON.stringify(made))
  await Bun.write(`${out}/manifest.json`, JSON.stringify({ ...rest, programs: programs.filter(({ id }) => made[id]) }, null, 1))
}
