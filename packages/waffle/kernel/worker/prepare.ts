/**
 * What the kernel adds to a program before it is compiled, so that one instance can run it again and again. In
 * production this belongs in Wafflify, which sees every instruction anyway. No index of the program changes: everything
 * new comes after what is there.
 *
 * A run has a memory size of its own. Wasm memory cannot shrink, so a memory that was used before may be larger than the
 * program expects. `memory.size` and `memory.grow` therefore count in a global, and the real memory grows only when it
 * is too small. What lies between the two sizes is zero when a run begins.
 *
 * The kernel makes the memory and gives it to the instance, because the part of the core beside the program needs it first.
 * So what the program says about its memory becomes an import. That says the same, and is the first one.
 *
 * One new function gives every global its first value. Another clears memory, and finds by itself where something was
 * written, so nothing depends on how a program uses its stack.
 *
 * A program with threads has a shared memory, which several instances use. So its size is not in a global: the program
 * asks the kernel, and also when it wakes a thread. Its start function fills the memory, and can be called again,
 * because no segment is dropped. The kernel decides how large the memory may become, not the program.
 *
 * What one instruction can move is limited, see `long-work.ts`.
 */
import { BYTES_PER_INSTRUCTION, LongWays, MANY_LOCALS, MOST, MOST_LOCALS } from "./long-code.ts"
import {
  COUNTED,
  ENTRY_SHIFT,
  INSTEAD,
  MOST_ENTRIES,
  MOST_UNCOUNTED,
  type Places,
  STEP,
  Work,
  workBodies,
} from "./long-work.ts"
import {
  body,
  Cursor,
  fail,
  FUNCREF,
  get,
  HAS_MAXIMUM,
  HEADER_BYTES,
  I32,
  i32,
  joined,
  Kind,
  limits,
  Misc,
  name,
  NOT_CONSTANT,
  Op,
  type Part,
  Section,
  sections,
  Simd,
  skipType,
  u32,
  VOID,
  walk,
} from "./wasm-code.ts"
import {
  ASK,
  Ask,
  ASK_COUNT,
  CLEAR,
  CLEAR_BLOCK,
  type FirstMemory,
  ENTRY,
  GLOBAL_PREFIX,
  GROW,
  MAIN,
  MEMORY_IMPORT,
  type OutsideMemory,
  PAGES,
  RESET,
  SIZE,
  SIZE_CALLS,
  SizeCall,
  START,
} from "./first-memory.ts"

const SIZE_CALL_COUNT = 3
/** Before the type of a table whose entries do not begin as null, with a zero behind it. */
const WITH_FIRST_VALUE = 0x40
const WITH_FIRST_VALUE_BYTES = 2
const WORK_COUNT = Object.values(Work).filter((value) => typeof value === "number").length
const SHARED = 2
const MUTABLE = 1
const FUNCTION_TYPE = 0x60
/** Most pages a 32-bit memory can have. */
const PAGE_LIMIT = 65536
/** With data further apart than this, a program gets a new instance for each run instead of a copy of its first memory. */
const MOST_FIRST = 1 << 26

export interface Prepared {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly first: FirstMemory
  /** The memory that each instance gets. Undefined when it is shared. */
  readonly outside: OutsideMemory | undefined
  /** False when a run changes something that the new functions do not put back, so an instance can run it only once. */
  readonly again: boolean
  /** Its memory is shared, and does not belong to its instance. */
  readonly shared: boolean
  /** Whether it asks if its turn is over, beside its loop checks. */
  readonly long: boolean
}
/** The same before it is put together, see `Module.pieces`. */
export interface InPieces extends Omit<Prepared, "bytes"> {
  readonly pieces: readonly Uint8Array[]
}

const ORDER = [
  Section.TYPE,
  Section.IMPORT,
  Section.FUNCTION,
  Section.TABLE,
  Section.MEMORY,
  Section.TAG,
  Section.GLOBAL,
  Section.EXPORT,
  Section.START,
  Section.ELEMENT,
  Section.DATA_COUNT,
  Section.CODE,
  Section.DATA,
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
    this.replace(id, [
      new Uint8Array(u32(count + more.length)),
      this.source.subarray(cursor.at, part.end),
      entries,
    ])
  }
  /** Without any pieces the section goes. */
  replace(id: Section, pieces: readonly Uint8Array[]): void {
    this.changed.set(id, pieces)
  }
  /** What makes the changed module, in order. The parts that stay as they were are views of the source. */
  get pieces(): readonly Uint8Array[] {
    const { source, changed } = this
    const chunks: Uint8Array[] = [source.subarray(0, HEADER_BYTES)]
    const add = (id: Section, pieces: readonly Uint8Array[]): void => {
      if (pieces.length === 0) return
      chunks.push(
        new Uint8Array([id].concat(u32(pieces.reduce((sum, piece) => sum + piece.length, 0)))),
      )
      for (const piece of pieces) chunks.push(piece)
    }
    const added = ORDER.filter((id) => changed.has(id) && !this.part(id))
    for (const { id, from, end } of this.parts) {
      while (
        id !== Section.CUSTOM &&
        added.length > 0 &&
        ORDER.indexOf(added[0]!) < ORDER.indexOf(id)
      ) {
        const next = added.shift()!
        add(next, changed.get(next)!)
      }
      add(id, (id === Section.CUSTOM ? undefined : changed.get(id)) ?? [source.subarray(from, end)])
    }
    return chunks
  }
}
function skipImport(cursor: Cursor, kind: Kind): void {
  if (kind === Kind.TAG || kind === Kind.TABLE) cursor.byte()
  if (kind === Kind.GLOBAL) cursor.pass(2)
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
  module.replace(Section.IMPORT, [
    module.source.subarray(part.from, at),
    new Uint8Array(any),
    module.source.subarray(end, part.end),
  ])
}
/** Lets the kernel make a memory that the program defines. Its number stays 0, and no other one changes. */
function importMemory(module: Module, { at, end }: Defined): void {
  const { source } = module
  const part = module.part(Section.IMPORT)
  const cursor = new Cursor(source, part?.from)
  const count = part ? cursor.u32() : 0
  const [space, field] = MEMORY_IMPORT
  module.replace(Section.IMPORT, [
    new Uint8Array(u32(count + 1).concat(name(space), name(field), Kind.MEMORY)),
    source.slice(at, end),
    source.subarray(cursor.at, part?.end ?? cursor.at),
  ])
  module.replace(Section.MEMORY, [])
}

const NO_LOCALS = 0
/** `memory.size`, counted in `pages`. */
const sizeBody = (pages: number): Uint8Array =>
  body([NO_LOCALS, Op.GLOBAL_GET].concat(u32(pages), Op.END))
/** `memory.grow`, counted in `pages`. When the real memory is too small, the kernel is asked for more. */
function growBody(pages: number, unary: number, table: number): Uint8Array {
  const DELTA = 0
  const WANTED = 1
  const refuse = [Op.IF, VOID, Op.I32_CONST].concat(i32(-1), Op.RETURN, Op.END)
  const current = [Op.GLOBAL_GET].concat(u32(pages))
  return body(
    [1, 1, I32].concat(
      // More than there can be.
      get(DELTA),
      Op.I32_CONST,
      i32(PAGE_LIMIT),
      Op.I32_GT_U,
      refuse,
      current,
      get(DELTA),
      Op.I32_ADD,
      Op.LOCAL_TEE,
      WANTED,
      Op.MEMORY_SIZE,
      0,
      Op.I32_GT_U,
      Op.IF,
      VOID,
      get(WANTED),
      Op.MEMORY_SIZE,
      0,
      Op.I32_SUB,
      Op.I32_CONST,
      Ask.GROW,
      Op.CALL_INDIRECT,
      u32(unary),
      u32(table),
      Op.I32_EQZ,
      refuse,
      Op.END,
      current,
      get(WANTED),
      Op.GLOBAL_SET,
      u32(pages),
      Op.END,
    ),
  )
}
/** Look for the first block that is not zero, and fill from there. A run has touched little, so most of it is only read. */
function clearBody(): Uint8Array {
  const FROM = 0
  const TO = 1
  const ALIGN = 4
  const V128_BYTES = 16
  const block = Array.from({ length: CLEAR_BLOCK / V128_BYTES }, (_, i) =>
    get(FROM).concat(
      Op.SIMD,
      Simd.LOAD,
      ALIGN,
      u32(i * V128_BYTES),
      i > 0 ? [Op.SIMD, Simd.OR] : [],
    ),
  ).flat()
  return body(
    [NO_LOCALS].concat(
      Op.BLOCK,
      VOID,
      Op.LOOP,
      VOID,
      get(FROM),
      get(TO),
      Op.I32_GE_U,
      Op.IF,
      VOID,
      Op.RETURN,
      Op.END,
      block,
      Op.SIMD,
      Simd.ANY_TRUE,
      Op.BR_IF,
      1,
      get(FROM),
      Op.I32_CONST,
      i32(CLEAR_BLOCK),
      Op.I32_ADD,
      Op.LOCAL_SET,
      FROM,
      Op.BR,
      0,
      Op.END,
      Op.END,
      get(FROM),
      Op.I32_CONST,
      i32(0),
      get(TO),
      get(FROM),
      Op.I32_SUB,
      Op.MISC,
      Misc.MEMORY_FILL,
      0,
      Op.END,
    ),
  )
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
  body(
    [NO_LOCALS].concat(
      answer,
      globals.flatMap(({ at, first }) => first.concat(Op.GLOBAL_SET, u32(at))),
      Op.END,
    ),
  )

/** What was found in the functions while they were changed. */
interface Code {
  /** The functions, one after the other, without their number. */
  readonly chunks: readonly Uint8Array[]
  /** Whether a function changes a table, or drops a segment, which no reset puts back. */
  readonly lasting: boolean
  /** Whether one has an instruction that can take long. */
  readonly long: boolean
}
/** The instructions that take the place of others. */
interface Instead {
  readonly replace: Replace
  /** The number of the first function of `long-work.ts`, for a module that gets them. */
  readonly work?: number
  /** Look for code that runs long without a loop check. */
  readonly strict?: boolean
}
const LASTING: ReadonlySet<number> = new Set([
  Misc.DATA_DROP,
  Misc.ELEM_DROP,
  Misc.TABLE_INIT,
  Misc.TABLE_COPY,
  Misc.TABLE_GROW,
  Misc.TABLE_FILL,
])
/** What to put in the place of an instruction that ends at the cursor. Undefined leaves it as it is. */
type Replace = (
  op: number,
  sub: number,
  cursor: Cursor,
  at: number,
) => readonly number[] | undefined
const sizes =
  (size: readonly number[], grow: readonly number[]): Replace =>
  (op) => {
    if (op === Op.MEMORY_SIZE) return size
    return op === Op.MEMORY_GROW ? grow : undefined
  }
/** The same for a shared memory. `wake` gets the instruction's offset as one more argument. */
const shares =
  (size: readonly number[], grow: readonly number[], wake: readonly number[]): Replace =>
  (op, sub, cursor, at) => {
    if (op === Op.ATOMIC) return [Op.I32_CONST].concat(i32(offsetOf(cursor, at)), wake)
    // Segments stay, so that the start function can run again.
    if (op === Op.MISC && sub === Misc.DATA_DROP)
      return Array.from({ length: cursor.at - at }, () => Op.NOP)
    return sizes(size, grow)(op, sub, cursor, at)
  }
/** The offset of an atomic instruction. */
function offsetOf({ bytes }: Cursor, at: number): number {
  const cursor = new Cursor(bytes, at + 1)
  cursor.skip()
  cursor.skip()
  return cursor.u32() | 0
}
/** The functions with other instructions for some. */
function rewriteCode(
  { source }: Module,
  part: Part,
  { replace, work, strict = false }: Instead,
): Code {
  const cursor = new Cursor(source, part.from)
  const chunks: Uint8Array[] = []
  const calls =
    work === undefined
      ? []
      : Array.from(
          { length: WORK_COUNT },
          (_, which) => new Uint8Array([Op.CALL].concat(u32(work + which))),
        )
  const count = cursor.u32()
  let copied = cursor.at
  let lasting = false
  let long = false
  let changes: { readonly at: number; readonly end: number; readonly by: Uint8Array }[] = []
  /** Count what a bulk instruction does, unless it is a small constant. */
  const measure = (at: number, sub: number, constant: number): void => {
    const instead = INSTEAD.get(sub)
    const counted = COUNTED.get(sub)
    const by = calls[instead ?? counted ?? WORK_COUNT]
    if (!by) return
    const small = counted === Work.COUNT_ENTRIES ? MOST_UNCOUNTED >> ENTRY_SHIFT : MOST_UNCOUNTED
    if (constant !== NOT_CONSTANT && new Cursor(source, constant + 1).i32() >>> 0 <= small) return
    long = true
    changes.push({ at, end: instead === undefined ? at : cursor.at, by })
  }
  /** Count `instructions` at a place where none are counted. */
  const add = (at: number, instructions: number): void => {
    long = true
    changes.push({
      at,
      end: at,
      by: new Uint8Array(
        [Op.I32_CONST].concat(
          i32(instructions * BYTES_PER_INSTRUCTION),
          Array.from(calls[Work.COUNT]!),
          Op.DROP,
        ),
      ),
    })
  }
  for (let left = count; left > 0; left--) {
    const start = cursor.at
    const length = cursor.u32()
    const from = cursor.at
    changes = []
    let locals = 0
    for (let groups = cursor.u32(); groups > 0; groups--) {
      locals += cursor.u32()
      skipType(cursor)
    }
    if (strict && locals > MOST_LOCALS) fail("a function with too many locals")
    if (strict && locals >= MANY_LOCALS) add(cursor.at, locals)
    const ways = strict ? new LongWays(source, (at) => add(at, MOST)) : undefined
    walk(
      cursor,
      (op, at, sub, constant) => {
        const by = replace(op, sub, cursor, at)
        if (by) {
          changes.push({ at, end: cursor.at, by: new Uint8Array(by) })
          return
        }
        lasting ||= op === Op.TABLE_SET || (op === Op.MISC && LASTING.has(sub))
        if (op === Op.MISC) measure(at, sub, constant)
      },
      ways && ((op, at) => ways.see(op, at)),
    )
    if (cursor.at !== from + length) fail("a function whose end is elsewhere")
    if (changes.length === 0) continue
    chunks.push(
      source.subarray(copied, start),
      new Uint8Array(
        u32(changes.reduce((sum, { at, end, by }) => sum + by.length - (end - at), length)),
      ),
    )
    copied = from
    for (const { at, end, by } of changes) {
      chunks.push(source.subarray(copied, at), by)
      copied = end
    }
  }
  return { chunks: chunks.concat(source.subarray(copied, part.end)), lasting, long }
}
/** Put the changed functions in, with `more` after them. */
function replaceCode(module: Module, { chunks }: Code, more: readonly Uint8Array[]): void {
  const count: Uint8Array = new Uint8Array(u32(module.count(Section.CODE) + more.length))
  module.replace(Section.CODE, [count].concat(chunks, more))
}

const PASSIVE = 1
const WITH_NUMBER = 2
/** What the data segments put into the memory. Undefined when a segment's address is known only once the program is there. */
function firstMemory(module: Module, pages: number): FirstMemory | undefined {
  const part = module.part(Section.DATA)
  const segments: { readonly at: number; readonly bytes: Uint8Array }[] = []
  let [first, last] = [Infinity, 0]
  const cursor = new Cursor(module.source, part?.from)
  for (let left = part ? cursor.u32() : 0; left > 0; left--) {
    const flags = cursor.u32()
    if (flags === WITH_NUMBER) cursor.skip()
    if (flags !== PASSIVE && cursor.byte() !== Op.I32_CONST) return undefined
    const at = flags === PASSIVE ? 0 : cursor.i32() >>> 0
    if (flags !== PASSIVE && cursor.byte() !== Op.END) return undefined
    const length = cursor.u32()
    if (flags !== PASSIVE) {
      segments.push({ at, bytes: module.source.subarray(cursor.at, cursor.at + length) })
      first = Math.min(first, at)
      last = Math.max(last, at + length)
    }
    cursor.pass(length)
  }
  if (segments.length === 0) return { pages, from: 0, bytes: new Uint8Array(0), length: 0 }
  const from = Math.floor(first / CLEAR_BLOCK) * CLEAR_BLOCK
  const end = Math.ceil(last / CLEAR_BLOCK) * CLEAR_BLOCK
  if (end - from > MOST_FIRST) return undefined
  const all = new Uint8Array(end - from)
  for (const { at, bytes } of segments) all.set(bytes, at - from)
  return { pages, from, bytes: all, length: all.length }
}

const functionType = (from: readonly number[], to: readonly number[]): number[] =>
  [FUNCTION_TYPE].concat(u32(from.length), from, u32(to.length), to)
const SIZE_TYPE = functionType([], [I32])
const GROW_TYPE = functionType([I32], [I32])
const CLEAR_TYPE = functionType([I32, I32], [])
const WAKE_TYPE = functionType([I32, I32, I32], [I32])
const MOVE_TYPE = functionType([I32, I32, I32], [])

/** New functions, with what goes into each section for them. */
interface Added {
  readonly types: number[][]
  readonly functions: number[][]
  readonly exports: number[][]
  readonly bodies: Uint8Array[]
}
const NUMBERS: ReadonlySet<number | undefined> = new Set([0x7f, 0x7e, 0x7d, 0x7c])
/**
 * Functions that answer each global, so that a check can compare them. An exported global would make the program slower.
 * JavaScript cannot read a vector, and never sees the same function in two instances.
 */
function gettersOf(globals: readonly Changeable[], type: number, func: number): Added {
  return {
    types: globals.map((global) => functionType([], global.type)),
    functions: globals.map((_, i) => u32(type + i)),
    exports: globals.map((_, i) =>
      name(`${GLOBAL_PREFIX}${i}`).concat(Kind.FUNCTION, u32(func + i)),
    ),
    bodies: globals.map(({ at }) => body([NO_LOCALS, Op.GLOBAL_GET].concat(u32(at), Op.END))),
  }
}

const MAIN_TYPE = functionType([], [])
/**
 * An engine runs a start function while it makes the instance. Nothing could stop it there, or let others go on. So it
 * is called at the beginning of every run instead, by a function that calls `_start` next.
 */
function mainOf(module: Module, type: number, func: number): Added {
  const start = module.part(Section.START)
  const entry = start && entryOf(module)
  if (entry === undefined) return { types: [], functions: [], exports: [], bodies: [] }
  const first = new Cursor(module.source, start!.from).u32()
  return {
    types: [MAIN_TYPE],
    functions: [u32(type)],
    exports: [name(MAIN).concat(Kind.FUNCTION, u32(func))],
    bodies: [body([NO_LOCALS, Op.CALL].concat(u32(first), Op.CALL, u32(entry), Op.END))],
  }
}
/** The number of the function `_start`. */
function entryOf(module: Module): number | undefined {
  const part = module.part(Section.EXPORT)
  const cursor = new Cursor(module.source, part?.from)
  for (let left = part ? cursor.u32() : 0; left > 0; left--) {
    const isEntry = cursor.name() === ENTRY
    const kind: Kind = cursor.byte()
    const index = cursor.u32()
    if (isEntry && kind === Kind.FUNCTION) return index
  }
  return undefined
}

/** The memory that a program defines. `at` and `end` are where its limits are. */
interface Defined extends OutsideMemory {
  readonly at: number
  readonly end: number
}
/** The code of a program with one memory of its own, and that memory. */
function ownMemory(module: Module): { readonly code: Part; readonly memory: Defined } {
  const memory = module.part(Section.MEMORY)
  const code = module.part(Section.CODE)
  if (!memory || !code || module.count(Section.MEMORY, Kind.MEMORY) !== 1)
    fail("it needs one memory of its own")
  const cursor = new Cursor(module.source, memory.from)
  // How many memories there are, which a module may write in more than one byte.
  cursor.skip()
  const { at } = cursor
  const { flags, initial, most } = limits(cursor)
  if (flags & ~HAS_MAXIMUM) fail(flags & SHARED ? "a shared memory" : "a memory of another kind")
  return { code, memory: { initial, maximum: most, at, end: cursor.at } }
}

/**
 * Throws for a program with a memory of another kind, or that has an instruction this file does not know. `checked` adds
 * what a check needs to see every global. `strict` is for a program that nobody vouches for.
 */
export function prepare(source: Uint8Array, checked = false, strict = false): Prepared {
  const { pieces, ...about } = inPieces(source, checked, strict)
  return { bytes: joined(pieces), ...about }
}
export function inPieces(source: Uint8Array, checked = false, strict = false): InPieces {
  const module = new Module(source)
  const imported = importedMemory(module)
  // Its start function, which nothing could stop, runs before the program does.
  if (imported && strict) fail("a program from outside with a memory that threads share")
  if (imported) return prepareShared(module, imported, checked)
  const { code, memory } = ownMemory(module)
  const { initial, maximum } = memory
  importMemory(module, memory)
  const pages = module.count(Section.GLOBAL, Kind.GLOBAL)
  const type = module.count(Section.TYPE)
  const size = module.count(Section.FUNCTION, Kind.FUNCTION)
  const [grow, reset, clear, work] = [size + 1, size + 2, size + 3, size + 4]
  const table = module.count(Section.TABLE, Kind.TABLE)
  const count = [Op.GLOBAL_GET].concat(u32(pages))
  const functions = rewriteCode(module, code, {
    replace: sizes(count, [Op.CALL].concat(u32(grow))),
    work,
    strict,
  })
  const extra = functions.long
    ? longWork({ work, left: pages + 1, unary: type + 1, table }, type + 3)
    : undefined
  const added = [{ at: pages, type: [I32], first: [Op.I32_CONST].concat(i32(initial)) }].concat(
    extra?.globals ?? [],
  )
  const globals = changeable(module).concat(added)
  const getters = gettersOf(
    checked ? globals.filter(({ type: [kind] }) => NUMBERS.has(kind)) : [],
    type + 3 + (extra?.types.length ?? 0),
    work + (extra?.bodies.length ?? 0),
  )
  const main = mainOf(
    module,
    type + 3 + (extra?.types.length ?? 0) + getters.types.length,
    work + (extra?.bodies.length ?? 0) + getters.bodies.length,
  )
  module.append(
    Section.TYPE,
    ...[SIZE_TYPE, GROW_TYPE, CLEAR_TYPE].concat(extra?.types ?? [], getters.types, main.types),
  )
  module.append(
    Section.FUNCTION,
    ...[type, type + 1, type, type + 2]
      .map((each) => u32(each))
      .concat(extra?.functions ?? [], getters.functions, main.functions),
  )
  module.append(Section.GLOBAL, ...added.map(({ first }) => [I32, MUTABLE].concat(first, Op.END)))
  module.replace(
    Section.TABLE,
    smallTables(module).concat(new Uint8Array([FUNCREF, HAS_MAXIMUM, ASK_COUNT, ASK_COUNT])),
  )
  module.replace(Section.START, [])
  module.append(
    Section.EXPORT,
    ...[
      name(ASK).concat(Kind.TABLE, u32(table)),
      name(PAGES).concat(Kind.GLOBAL, u32(pages)),
      name(SIZE).concat(Kind.FUNCTION, u32(size)),
      name(GROW).concat(Kind.FUNCTION, u32(grow)),
      name(RESET).concat(Kind.FUNCTION, u32(reset)),
      name(CLEAR).concat(Kind.FUNCTION, u32(clear)),
    ].concat(getters.exports, main.exports),
  )
  replaceCode(
    module,
    functions,
    [
      sizeBody(pages),
      growBody(pages, type + 1, table),
      resetBody(globals, count),
      clearBody(),
    ].concat(extra?.bodies ?? [], getters.bodies, main.bodies),
  )
  const first = firstMemory(module, initial)
  const again = !functions.lasting && first !== undefined
  return {
    pieces: module.pieces,
    first: first ?? { pages: initial, from: 0, bytes: new Uint8Array(0), length: 0 },
    outside: { initial, maximum },
    again,
    shared: false,
    long: functions.long,
  }
}
/** The module's tables, each with a maximum of `MOST_ENTRIES` or less, after the count of them and one more. */
function smallTables(module: Module): Uint8Array[] {
  const { source } = module
  const part = module.part(Section.TABLE)
  const cursor = new Cursor(source, part?.from)
  const count = part ? cursor.u32() : 0
  const all: Uint8Array[] = [new Uint8Array(u32(count + 1))]
  for (let left = count; left > 0; left--) {
    const from = cursor.at
    const hasFirst = source[from] === WITH_FIRST_VALUE
    if (hasFirst) cursor.pass(WITH_FIRST_VALUE_BYTES)
    skipType(cursor)
    const type = source.subarray(from, cursor.at)
    const { flags, initial, most = MOST_ENTRIES } = limits(cursor)
    if (flags & ~HAS_MAXIMUM) fail("a table of another kind")
    if (initial > MOST_ENTRIES) fail("a table that is too large")
    all.push(
      type,
      new Uint8Array([HAS_MAXIMUM].concat(u32(initial), u32(Math.min(most, MOST_ENTRIES)))),
    )
    const valueAt = cursor.at
    if (hasFirst) walk(cursor, () => {})
    all.push(source.subarray(valueAt, cursor.at))
  }
  return all
}
/** What a module gets that has long instructions. */
function longWork(places: Places, type: number) {
  return {
    globals: [{ at: places.left, type: [I32], first: [Op.I32_CONST].concat(i32(STEP)) }],
    types: [MOVE_TYPE],
    functions: [places.unary, type, type, type, type, places.unary].map((each) => u32(each)),
    bodies: workBodies(places),
  }
}

/** Calls a function of the kernel, which is in `table`. Its arguments are on the stack. */
const throughTable = (call: SizeCall, type: number, table: number): number[] =>
  [Op.I32_CONST, call, Op.CALL_INDIRECT].concat(u32(type), u32(table))
function prepareShared(module: Module, imported: Imported, checked: boolean): InPieces {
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
  module.append(
    Section.TYPE,
    ...[SIZE_TYPE, GROW_TYPE, CLEAR_TYPE, WAKE_TYPE].concat(getters.types),
  )
  module.append(
    Section.FUNCTION,
    ...[u32(type), u32(growType), u32(type), u32(clearType), u32(wakeType)].concat(
      getters.functions,
    ),
  )
  module.append(Section.TABLE, [FUNCREF, HAS_MAXIMUM, SIZE_CALL_COUNT, SIZE_CALL_COUNT])
  module.append(
    Section.EXPORT,
    ...[
      name(SIZE_CALLS).concat(Kind.TABLE, u32(table)),
      name(SIZE).concat(Kind.FUNCTION, u32(size)),
      name(GROW).concat(Kind.FUNCTION, u32(grow)),
      name(RESET).concat(Kind.FUNCTION, u32(reset)),
      name(CLEAR).concat(Kind.FUNCTION, u32(clear)),
    ].concat(
      start ? [name(START).concat(Kind.FUNCTION, u32(new Cursor(source, start.from).u32()))] : [],
      getters.exports,
    ),
  )
  const call = (func: number): number[] => [Op.CALL].concat(u32(func))
  const functions = rewriteCode(module, code, {
    replace: shares(call(size), call(grow), call(wake)),
  })
  replaceCode(
    module,
    functions,
    [
      body([NO_LOCALS].concat(throughTable(SizeCall.SIZE, type, table), Op.END)),
      body([NO_LOCALS].concat(get(0), throughTable(SizeCall.GROW, growType, table), Op.END)),
      resetBody(globals, [Op.I32_CONST, 0]),
      clearBody(),
      body(
        [NO_LOCALS].concat(
          get(0),
          get(1),
          get(2),
          throughTable(SizeCall.WAKE, wakeType, table),
          Op.END,
        ),
      ),
    ].concat(getters.bodies),
  )
  const first = firstMemory(module, imported.initial)
  // Bytes that the engine itself puts into the memory would be missing in the next run.
  const again = !functions.lasting && first !== undefined && first.bytes.length === 0
  return {
    pieces: module.pieces,
    first: { pages: imported.initial, from: 0, bytes: new Uint8Array(0), length: 0 },
    outside: undefined,
    again,
    shared: true,
    long: false,
  }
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
  module.append(
    Section.EXPORT,
    name(SIZE_CALLS).concat(Kind.TABLE, u32(table)),
    name(RESET).concat(Kind.FUNCTION, u32(reset)),
  )
  const replace = shared
    ? shares(through(SizeCall.SIZE), through(SizeCall.GROW), through(SizeCall.WAKE))
    : sizes(through(SizeCall.SIZE), through(SizeCall.GROW))
  const functions = rewriteCode(module, code, { replace })
  if (functions.lasting) fail("a companion that changes a table")
  replaceCode(module, functions, [resetBody(changeable(module), [Op.I32_CONST, 0])])
  return joined(module.pieces)
}
