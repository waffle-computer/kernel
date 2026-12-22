/**
 * What the prototype adds to a program before it is compiled, so that one instance can run it again and again. In
 * production this belongs in Wafflify, which sees every instruction anyway. No index of the program changes: everything
 * new comes after what is there.
 *
 * A run has a memory size of its own. Wasm memory cannot shrink, so a memory that was used before may be larger than the
 * program expects. `memory.size` and `memory.grow` therefore count in a global, and the real memory grows only when it
 * is too small. What lies between the two sizes is zero when a run begins.
 *
 * One new function gives every global its first value. Another clears memory, and finds by itself where something was
 * written, so nothing depends on how a program uses its stack.
 *
 * A program with threads has a shared memory, which several instances use. So its size is not in a global: the program
 * asks the kernel, and also when it wakes a thread. Its start function fills the memory, and can be called again,
 * because no segment is dropped. The kernel decides how large the memory may become, not the program.
 */
import {
  Atomic, Cursor, fail, FUNCREF, HEADER_BYTES, I32, i32, Kind, Misc, name, Op, type Part, Section, sections, Simd, skipType, u32, VOID, walk,
} from "./wasm-code.ts"

/** The global that holds the size of this run, in pages. */
export const PAGES = "__waffle_pages"
/** `memory.size` and `memory.grow` as functions, for the copies that a fork continues in. */
export const SIZE = "__waffle_size"
export const GROW = "__waffle_grow"
/** The table in which those copies find the two. A program with a shared memory finds them there itself. */
export const SIZE_CALLS = "__waffle_size_calls"
export enum SizeCall {
  SIZE = 0,
  GROW = 1,
  /** Wake threads that wait for an address: the address, how many, and the offset of the instruction. */
  WAKE = 2,
}
const SIZE_CALL_COUNT = 3
/** Fills the memory of a program with a shared one, if it is all zero. The engine does not call it, the kernel does. */
export const START = "__waffle_start"
/** Gives the globals their first values, and answers how many pages the program had. */
export const RESET = "__waffle_reset"
/** Clears memory from one address to another. Both are multiples of `CLEAR_BLOCK`. */
export const CLEAR = "__waffle_clear"
export const CLEAR_BLOCK = 128
/** With a number after it, a function that answers one global. Only for checks. */
export const GLOBAL_PREFIX = "__waffle_global_"

const HAS_MAXIMUM = 1
const SHARED = 2
const MUTABLE = 1
const FUNCTION_TYPE = 0x60
/** Most pages a 32-bit memory can have. */
const PAGE_LIMIT = 65536
/** `memory.size` and `memory.grow` with the number of the memory. */

/** The memory of an instance that has not run. */
export interface FirstMemory {
  readonly pages: number
  /** What is not zero in it: `bytes`, at the address `from`. */
  readonly from: number
  readonly bytes: Uint8Array
}
export interface Prepared {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly first: FirstMemory
  /** False when a run changes something that the new functions do not put back, so an instance can run it only once. */
  readonly again: boolean
  /** Its memory is shared, and does not belong to its instance. */
  readonly shared: boolean
}

const ORDER = [
  Section.TYPE, Section.IMPORT, Section.FUNCTION, Section.TABLE, Section.MEMORY, Section.TAG, Section.GLOBAL,
  Section.EXPORT, Section.START, Section.ELEMENT, Section.DATA_COUNT, Section.CODE, Section.DATA,
]
/** A module whose sections can get more entries at their end. */
class Module {
  private readonly parts: readonly Part[]
  private readonly changed = new Map<Section, readonly Uint8Array[]>()
  private readonly imported = new Map<Kind, number>()
  constructor(readonly source: Uint8Array) {
    this.parts = sections(source)
    this.countImports()
  }
  part(id: Section): Part | undefined {
    return this.parts.find((part) => part.id === id)
  }
  private entries(id: Section): number {
    const part = this.part(id)
    return part ? new Cursor(this.source, part.from).u32() : 0
  }
  /** How many there are, and so the number of the next one. */
  count(section: Section, kind?: Kind): number {
    return this.entries(section) + (kind === undefined ? 0 : (this.imported.get(kind) ?? 0))
  }
  private countImports(): void {
    const part = this.part(Section.IMPORT)
    if (!part) return
    const cursor = new Cursor(this.source, part.from)
    for (let left = cursor.u32(); left > 0; left--) {
      cursor.name()
      cursor.name()
      const kind: Kind = cursor.byte()
      this.imported.set(kind, (this.imported.get(kind) ?? 0) + 1)
      skipImport(cursor, kind)
    }
  }
  append(id: Section, ...more: readonly (readonly number[])[]): void {
    const part = this.part(id)
    const entries = new Uint8Array(more.flat())
    if (!part) return this.replace(id, [new Uint8Array(u32(more.length)), entries])
    const cursor = new Cursor(this.source, part.from)
    const count = cursor.u32()
    this.replace(id, [new Uint8Array(u32(count + more.length)), this.source.subarray(cursor.at, part.end), entries])
  }
  /** Without any pieces the section goes. */
  replace(id: Section, pieces: readonly Uint8Array[]): void {
    this.changed.set(id, pieces)
  }
  get bytes(): Uint8Array<ArrayBuffer> {
    const { source, changed } = this
    const chunks: Uint8Array[] = [source.subarray(0, HEADER_BYTES)]
    const add = (id: Section, pieces: readonly Uint8Array[]): void => {
      if (pieces.length === 0) return
      chunks.push(new Uint8Array([id].concat(u32(pieces.reduce((sum, piece) => sum + piece.length, 0)))))
      for (const piece of pieces) chunks.push(piece)
    }
    const added = ORDER.filter((id) => changed.has(id) && !this.part(id))
    for (const { id, from, end } of this.parts) {
      while (id !== Section.CUSTOM && added.length > 0 && ORDER.indexOf(added[0]!) < ORDER.indexOf(id)) {
        const next = added.shift()!
        add(next, changed.get(next)!)
      }
      add(id, (id === Section.CUSTOM ? undefined : changed.get(id)) ?? [source.subarray(from, end)])
    }
    return join(chunks)
  }
}
function skipImport(cursor: Cursor, kind: Kind): void {
  if (kind === Kind.TAG || kind === Kind.TABLE) cursor.byte()
  if (kind === Kind.GLOBAL) cursor.at += 2
  else if (kind === Kind.MEMORY || kind === Kind.TABLE) limits(cursor)
  else cursor.skip()
}
/** The memory that a program imports. `at` and `end` are where its limits are. */
interface Imported {
  readonly at: number
  readonly end: number
  readonly flags: number
  readonly initial: number
}
function importedMemory(module: Module): Imported | undefined {
  const part = module.part(Section.IMPORT)
  if (!part) return undefined
  const cursor = new Cursor(module.source, part.from)
  for (let left = cursor.u32(); left > 0; left--) {
    cursor.name()
    cursor.name()
    const kind: Kind = cursor.byte()
    const at = cursor.at
    if (kind !== Kind.MEMORY) {
      skipImport(cursor, kind)
      continue
    }
    const { flags, initial } = limits(cursor)
    return { at, end: cursor.at, flags, initial }
  }
  return undefined
}
/** Lets a module take a shared memory of any size. What it asks for is up to the kernel. */
function takeAnyMemory(module: Module, { at, end }: Imported): void {
  const part = module.part(Section.IMPORT)!
  const any = [SHARED | HAS_MAXIMUM, 0].concat(u32(PAGE_LIMIT))
  module.replace(Section.IMPORT, [module.source.subarray(part.from, at), new Uint8Array(any), module.source.subarray(end, part.end)])
}
function limits(cursor: Cursor): { readonly flags: number; readonly initial: number } {
  const flags = cursor.byte()
  const initial = cursor.u32()
  if (flags & HAS_MAXIMUM) cursor.u32()
  return { flags, initial }
}
function join(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.length
  }
  return bytes
}

const body = (code: readonly number[]): Uint8Array => new Uint8Array(u32(code.length).concat(code))
const NO_LOCALS = 0
const get = (local: number): number[] => [Op.LOCAL_GET, local]
/** `memory.size`, counted in `pages`. */
const sizeBody = (pages: number): Uint8Array => body([NO_LOCALS, Op.GLOBAL_GET].concat(u32(pages), Op.END))
/**
 * `memory.grow`, counted in `pages`. When the real memory is too small it gets half as much again as the run has grown,
 * because WebKit copies every memory after the eighth at each step. A program that grows by one step at a time would
 * otherwise wait for the square of its size.
 */
function growBody(pages: number, initial: number): Uint8Array {
  const DELTA = 0
  const WANTED = 1
  const refuse = [Op.IF, VOID, Op.I32_CONST].concat(i32(-1), Op.RETURN, Op.END)
  const current = [Op.GLOBAL_GET].concat(u32(pages))
  const missing = get(WANTED).concat(Op.MEMORY_SIZE, 0, Op.I32_SUB)
  const ahead = get(WANTED).concat(Op.I32_CONST, i32(initial), Op.I32_SUB, Op.I32_CONST, 1, Op.I32_SHR_U)
  const failed = [Op.MEMORY_GROW, 0, Op.I32_CONST].concat(i32(-1), Op.I32_EQ)
  return body([1, 1, I32].concat(
    // More than there can be.
    get(DELTA), Op.I32_CONST, i32(PAGE_LIMIT), Op.I32_GT_U, refuse,
    current, get(DELTA), Op.I32_ADD, Op.LOCAL_TEE, WANTED,
    Op.MEMORY_SIZE, 0, Op.I32_GT_U, Op.IF, VOID,
    missing, ahead, Op.I32_ADD, failed, Op.IF, VOID, missing, failed, refuse, Op.END,
    Op.END,
    current, get(WANTED), Op.GLOBAL_SET, u32(pages), Op.END,
  ))
}
/** Look for the first block that is not zero, and fill from there. A run has touched little, so most of it is only read. */
function clearBody(): Uint8Array {
  const FROM = 0
  const TO = 1
  const ALIGN = 4
  const V128_BYTES = 16
  const block = Array.from({ length: CLEAR_BLOCK / V128_BYTES }, (_, i) => get(FROM).concat(Op.SIMD, Simd.LOAD, ALIGN, u32(i * V128_BYTES), i > 0 ? [Op.SIMD, Simd.OR] : [])).flat()
  return body([NO_LOCALS].concat(
    Op.BLOCK, VOID, Op.LOOP, VOID,
    get(FROM), get(TO), Op.I32_GE_U, Op.IF, VOID, Op.RETURN, Op.END,
    block, Op.SIMD, Simd.ANY_TRUE, Op.BR_IF, 1,
    get(FROM), Op.I32_CONST, i32(CLEAR_BLOCK), Op.I32_ADD, Op.LOCAL_SET, FROM, Op.BR, 0,
    Op.END, Op.END,
    get(FROM), Op.I32_CONST, i32(0), get(TO), get(FROM), Op.I32_SUB, Op.MISC, Misc.MEMORY_FILL, 0, Op.END,
  ))
}

/** A global that a program can change. */
interface Changeable {
  readonly at: number
  readonly type: readonly number[]
  /** The instructions that make its first value. */
  readonly first: readonly number[]
}
function changeable(module: Module): Changeable[] {
  const part = module.part(Section.GLOBAL)
  if (!part) return []
  const { source } = module
  const cursor = new Cursor(source, part.from)
  const found: Changeable[] = []
  const count = cursor.u32()
  for (let i = 0, at = module.count(Section.GLOBAL, Kind.GLOBAL) - count; i < count; i++, at++) {
    const typeAt = cursor.at
    skipType(cursor)
    const type = Array.from(source.subarray(typeAt, cursor.at))
    const mutable = cursor.byte() === MUTABLE
    const from = cursor.at
    walk(cursor, () => {})
    if (mutable) found.push({ at, type, first: Array.from(source.subarray(from, cursor.at - 1)) })
  }
  return found
}
const resetBody = (globals: readonly Changeable[], answer: readonly number[]): Uint8Array =>
  body([NO_LOCALS].concat(answer, globals.flatMap(({ at, first }) => first.concat(Op.GLOBAL_SET, u32(at))), Op.END))

/** What was found in the functions while they were changed. */
interface Code {
  readonly pieces: readonly Uint8Array[]
  /** Whether a function changes a table, or drops a segment, which no reset puts back. */
  readonly lasting: boolean
}
const LASTING: ReadonlySet<number> = new Set([Misc.DATA_DROP, Misc.ELEM_DROP, Misc.TABLE_INIT, Misc.TABLE_COPY, Misc.TABLE_GROW, Misc.TABLE_FILL])
/** What to put in the place of an instruction that ends at the cursor. Undefined leaves it as it is. */
type Instead = (op: number, sub: number, cursor: Cursor, at: number) => readonly number[] | undefined
const sizes = (size: readonly number[], grow: readonly number[]): Instead => (op) => (op === Op.MEMORY_SIZE ? size : op === Op.MEMORY_GROW ? grow : undefined)
/** The same for a shared memory. `wake` gets the instruction's offset as one more argument. */
const shares = (size: readonly number[], grow: readonly number[], wake: readonly number[]): Instead => (op, sub, cursor, at) => {
  if (op === Op.ATOMIC) return [Op.I32_CONST].concat(i32(offsetOf(cursor, at)), wake)
  // Segments stay, so that the start function can run again.
  if (op === Op.MISC && sub === Misc.DATA_DROP) return Array.from({ length: cursor.at - at }, () => Op.NOP)
  return sizes(size, grow)(op, sub, cursor, at)
}
/** The offset of an atomic instruction. */
function offsetOf({ bytes }: Cursor, at: number): number {
  const cursor = new Cursor(bytes, at + 1)
  cursor.skip()
  cursor.skip()
  return cursor.u32() | 0
}
/** The functions with `instead` for some instructions, and `more` functions after them. */
function rewriteCode({ source }: Module, part: Part, instead: Instead, more: readonly Uint8Array[]): Code {
  const cursor = new Cursor(source, part.from)
  const count = cursor.u32()
  const chunks: Uint8Array[] = [new Uint8Array(u32(count + more.length))]
  let copied = cursor.at
  let lasting = false
  for (let left = count; left > 0; left--) {
    const start = cursor.at
    const length = cursor.u32()
    const from = cursor.at
    const changes: { readonly at: number; readonly end: number; readonly by: readonly number[] }[] = []
    for (let locals = cursor.u32(); locals > 0; locals--) {
      cursor.skip()
      skipType(cursor)
    }
    walk(cursor, (op, at, sub) => {
      const by = instead(op, sub, cursor, at)
      if (by) changes.push({ at, end: cursor.at, by })
      else lasting ||= op === Op.TABLE_SET || (op === Op.MISC && LASTING.has(sub))
    })
    if (cursor.at !== from + length) fail("a function whose end is elsewhere")
    if (changes.length === 0) continue
    chunks.push(source.subarray(copied, start), new Uint8Array(u32(changes.reduce((sum, { at, end, by }) => sum + by.length - (end - at), length))))
    copied = from
    for (const { at, end, by } of changes) {
      chunks.push(source.subarray(copied, at), new Uint8Array(by))
      copied = end
    }
  }
  return { pieces: chunks.concat(source.subarray(copied, part.end), more), lasting }
}

const PASSIVE = 1
const WITH_NUMBER = 2
/** What the data segments put into the memory. Undefined when a segment's address is known only once the program is there. */
function firstMemory(module: Module, pages: number): FirstMemory | undefined {
  const part = module.part(Section.DATA)
  const segments: { readonly at: number; readonly bytes: Uint8Array }[] = []
  const cursor = new Cursor(module.source, part?.from)
  for (let left = part ? cursor.u32() : 0; left > 0; left--) {
    const flags = cursor.u32()
    if (flags === WITH_NUMBER) cursor.skip()
    if (flags !== PASSIVE && cursor.byte() !== Op.I32_CONST) return undefined
    const at = flags === PASSIVE ? 0 : cursor.i32() >>> 0
    if (flags !== PASSIVE && cursor.byte() !== Op.END) return undefined
    const length = cursor.u32()
    if (flags !== PASSIVE) segments.push({ at, bytes: module.source.subarray(cursor.at, cursor.at + length) })
    cursor.at += length
  }
  if (segments.length === 0) return { pages, from: 0, bytes: new Uint8Array(0) }
  const from = Math.floor(Math.min(...segments.map(({ at }) => at)) / CLEAR_BLOCK) * CLEAR_BLOCK
  const end = Math.ceil(Math.max(...segments.map(({ at, bytes }) => at + bytes.length)) / CLEAR_BLOCK) * CLEAR_BLOCK
  const all = new Uint8Array(end - from)
  for (const { at, bytes } of segments) all.set(bytes, at - from)
  return { pages, from, bytes: all }
}

const functionType = (from: readonly number[], to: readonly number[]): number[] => [FUNCTION_TYPE].concat(u32(from.length), from, u32(to.length), to)
const SIZE_TYPE = functionType([], [I32])
const GROW_TYPE = functionType([I32], [I32])
const CLEAR_TYPE = functionType([I32, I32], [])
const WAKE_TYPE = functionType([I32, I32, I32], [I32])

/** Functions that answer each global, so that a check can compare them. An exported global would make the program slower. */
function gettersOf(globals: readonly Changeable[], type: number, func: number): { readonly types: number[][]; readonly functions: number[][]; readonly exports: number[][]; readonly bodies: Uint8Array[] } {
  return {
    types: globals.map((global) => functionType([], global.type)),
    functions: globals.map((_, i) => u32(type + i)),
    exports: globals.map((_, i) => name(`${GLOBAL_PREFIX}${i}`).concat(Kind.FUNCTION, u32(func + i))),
    bodies: globals.map(({ at }) => body([NO_LOCALS, Op.GLOBAL_GET].concat(u32(at), Op.END))),
  }
}

/**
 * Throws for a program with a memory of another kind, or that has an instruction this file does not know. `checked` adds
 * what a check needs to see every global.
 */
export function prepare(source: Uint8Array, checked = false): Prepared {
  const module = new Module(source)
  const imported = importedMemory(module)
  if (imported) return prepareShared(module, imported, checked)
  const memory = module.part(Section.MEMORY)
  const code = module.part(Section.CODE)
  if (!memory || !code || module.count(Section.MEMORY, Kind.MEMORY) !== 1) fail("it needs one memory of its own")
  const { flags, initial } = limits(new Cursor(source, memory.from + 1))
  if (flags & ~HAS_MAXIMUM) fail(flags & SHARED ? "a shared memory" : "a memory of another kind")
  const pages = module.count(Section.GLOBAL, Kind.GLOBAL)
  const type = module.count(Section.TYPE)
  const size = module.count(Section.FUNCTION, Kind.FUNCTION)
  const [grow, reset, clear, next] = [size + 1, size + 2, size + 3, size + 4]
  const globals = changeable(module).concat({ at: pages, type: [I32], first: [Op.I32_CONST].concat(i32(initial)) })
  const getters = gettersOf(checked ? globals : [], type + 3, next)
  module.append(Section.TYPE, ...[SIZE_TYPE, GROW_TYPE, CLEAR_TYPE].concat(getters.types))
  module.append(Section.FUNCTION, ...[u32(type), u32(type + 1), u32(type), u32(type + 2)].concat(getters.functions))
  module.append(Section.GLOBAL, [I32, MUTABLE, Op.I32_CONST].concat(i32(initial), Op.END))
  module.append(Section.EXPORT, ...[
    name(PAGES).concat(Kind.GLOBAL, u32(pages)),
    name(SIZE).concat(Kind.FUNCTION, u32(size)),
    name(GROW).concat(Kind.FUNCTION, u32(grow)),
    name(RESET).concat(Kind.FUNCTION, u32(reset)),
    name(CLEAR).concat(Kind.FUNCTION, u32(clear)),
  ].concat(getters.exports))
  const count = [Op.GLOBAL_GET].concat(u32(pages))
  const { pieces, lasting } = rewriteCode(module, code, sizes(count, [Op.CALL].concat(u32(grow))), [sizeBody(pages), growBody(pages, initial), resetBody(globals, count), clearBody()].concat(getters.bodies))
  module.replace(Section.CODE, pieces)
  const first = firstMemory(module, initial)
  const again = !lasting && !module.part(Section.START) && first !== undefined
  return { bytes: module.bytes, first: first ?? { pages: initial, from: 0, bytes: new Uint8Array(0) }, again, shared: false }
}

/** Calls a function of the kernel, which is in `table`. Its arguments are on the stack. */
const throughTable = (call: SizeCall, type: number, table: number): number[] => [Op.I32_CONST, call, Op.CALL_INDIRECT].concat(u32(type), u32(table))
function prepareShared(module: Module, imported: Imported, checked: boolean): Prepared {
  const { source } = module
  const code = module.part(Section.CODE)
  if (!code || module.part(Section.MEMORY)) fail("it needs one memory")
  if (!(imported.flags & SHARED)) fail("an imported memory that is not shared")
  const table = module.count(Section.TABLE, Kind.TABLE)
  const type = module.count(Section.TYPE)
  const size = module.count(Section.FUNCTION, Kind.FUNCTION)
  const [grow, reset, clear, wake, next] = [size + 1, size + 2, size + 3, size + 4, size + 5]
  const [growType, clearType, wakeType] = [type + 1, type + 2, type + 3]
  const globals = changeable(module)
  const getters = gettersOf(checked ? globals : [], type + 4, next)
  const start = module.part(Section.START)
  takeAnyMemory(module, imported)
  // It wakes threads, and the table that this goes through is still empty while the instance is made.
  if (start) module.replace(Section.START, [])
  module.append(Section.TYPE, ...[SIZE_TYPE, GROW_TYPE, CLEAR_TYPE, WAKE_TYPE].concat(getters.types))
  module.append(Section.FUNCTION, ...[u32(type), u32(growType), u32(type), u32(clearType), u32(wakeType)].concat(getters.functions))
  module.append(Section.TABLE, [FUNCREF, HAS_MAXIMUM, SIZE_CALL_COUNT, SIZE_CALL_COUNT])
  module.append(Section.EXPORT, ...[
    name(SIZE_CALLS).concat(Kind.TABLE, u32(table)),
    name(SIZE).concat(Kind.FUNCTION, u32(size)),
    name(GROW).concat(Kind.FUNCTION, u32(grow)),
    name(RESET).concat(Kind.FUNCTION, u32(reset)),
    name(CLEAR).concat(Kind.FUNCTION, u32(clear)),
  ].concat(start ? [name(START).concat(Kind.FUNCTION, u32(new Cursor(source, start.from).u32()))] : [], getters.exports))
  const call = (func: number): number[] => [Op.CALL].concat(u32(func))
  const { pieces, lasting } = rewriteCode(module, code, shares(call(size), call(grow), call(wake)), [
    body([NO_LOCALS].concat(throughTable(SizeCall.SIZE, type, table), Op.END)),
    body([NO_LOCALS].concat(get(0), throughTable(SizeCall.GROW, growType, table), Op.END)),
    resetBody(globals, [Op.I32_CONST, 0]),
    clearBody(),
    body([NO_LOCALS].concat(get(0), get(1), get(2), throughTable(SizeCall.WAKE, wakeType, table), Op.END)),
  ].concat(getters.bodies))
  module.replace(Section.CODE, pieces)
  const first = firstMemory(module, imported.initial)
  // Bytes that the engine itself puts into the memory would be missing in the next run.
  const again = !lasting && first !== undefined && first.bytes.length === 0
  return { bytes: module.bytes, first: { pages: imported.initial, from: 0, bytes: new Uint8Array(0) }, again, shared: true }
}

/**
 * The same for the module with the copies that a fork continues in. An import would change its numbers, so the copies
 * call the program's own functions through a table that it exports.
 */
export function prepareCompanion(source: Uint8Array): Uint8Array<ArrayBuffer> {
  const module = new Module(source)
  const code = module.part(Section.CODE)
  if (!code) fail("a companion without code")
  const table = module.count(Section.TABLE, Kind.TABLE)
  const type = module.count(Section.TYPE)
  const reset = module.count(Section.FUNCTION, Kind.FUNCTION)
  const through = (call: SizeCall): number[] => throughTable(call, type + call, table)
  const imported = importedMemory(module)
  const shared = imported !== undefined && (imported.flags & SHARED) !== 0
  if (shared) takeAnyMemory(module, imported)
  module.append(Section.TYPE, SIZE_TYPE, GROW_TYPE, WAKE_TYPE)
  module.append(Section.FUNCTION, u32(type))
  module.append(Section.TABLE, [FUNCREF, HAS_MAXIMUM, SIZE_CALL_COUNT, SIZE_CALL_COUNT])
  module.append(Section.EXPORT, name(SIZE_CALLS).concat(Kind.TABLE, u32(table)), name(RESET).concat(Kind.FUNCTION, u32(reset)))
  const instead = shared ? shares(through(SizeCall.SIZE), through(SizeCall.GROW), through(SizeCall.WAKE)) : sizes(through(SizeCall.SIZE), through(SizeCall.GROW))
  const { pieces, lasting } = rewriteCode(module, code, instead, [resetBody(changeable(module), [Op.I32_CONST, 0])])
  if (lasting) fail("a companion that changes a table")
  module.replace(Section.CODE, pieces)
  return module.bytes
}
