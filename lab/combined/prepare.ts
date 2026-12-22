/**
 * What the prototype adds to a program before it is compiled. In production this belongs in Wafflify, which sees every
 * instruction anyway. No index of the program changes: everything new comes after what is there.
 *
 * A run has a memory size of its own. Wasm memory cannot shrink, so a memory that was used before may be larger than the
 * program expects. `memory.size` and `memory.grow` therefore count in a global, and the real memory grows only when it
 * is too small. What lies between the two sizes is zero when a run begins.
 */
import { Cursor, fail, FUNCREF, HEADER_BYTES, I32, i32, Kind, name, Op, type Part, Section, sections, u32, VOID, walk } from "./wasm-code.ts"

/** Where a prepared program finds its memory. */
export const MEMORY_MODULE = "lab"
export const MEMORY_NAME = "memory"
/** The global that holds the size of this run, in pages. */
export const PAGES = "__waffle_pages"
/** `memory.size` and `memory.grow` as functions, for the copies that a fork continues in. */
export const SIZE = "__waffle_size"
export const GROW = "__waffle_grow"
/** The table in which those copies find the two. */
export const SIZE_CALLS = "__waffle_size_calls"
export enum SizeCall {
  SIZE = 0,
  GROW = 1,
}
const SIZE_CALL_COUNT = 2

const HAS_MAXIMUM = 1
const SHARED = 2
const MUTABLE = 1
const FUNCTION_TYPE = 0x60
/** Most pages a 32-bit memory can have. */
const PAGE_LIMIT = 65536
/** `memory.size` and `memory.grow` with the number of the memory. */
const OLD_BYTES = 2

export interface MemoryShape {
  readonly initial: number
  readonly maximum: number | undefined
}
export interface Prepared {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly shape: MemoryShape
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
function limits(cursor: Cursor): { readonly flags: number; readonly shape: MemoryShape } {
  const flags = cursor.byte()
  const initial = cursor.u32()
  return { flags, shape: { initial, maximum: flags & HAS_MAXIMUM ? cursor.u32() : undefined } }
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
/** `memory.size`, counted in `pages`. */
const sizeBody = (pages: number): Uint8Array => body([NO_LOCALS, Op.GLOBAL_GET].concat(u32(pages), Op.END))
/** `memory.grow`, counted in `pages`. */
function growBody(pages: number): Uint8Array {
  const DELTA = 0
  const WANTED = 1
  const get = (local: number): number[] => [Op.LOCAL_GET, local]
  const refuse = [Op.IF, VOID, Op.I32_CONST].concat(i32(-1), Op.RETURN, Op.END)
  const current = [Op.GLOBAL_GET].concat(u32(pages))
  const missing = get(WANTED).concat(Op.MEMORY_SIZE, 0, Op.I32_SUB)
  return body([1, 1, I32].concat(
    // More than there can be.
    get(DELTA), Op.I32_CONST, i32(PAGE_LIMIT), Op.I32_GT_U, refuse,
    current, get(DELTA), Op.I32_ADD, Op.LOCAL_TEE, WANTED,
    // The real memory grows by what is missing.
    Op.MEMORY_SIZE, 0, Op.I32_GT_U, Op.IF, VOID, missing, Op.MEMORY_GROW, 0, Op.I32_CONST, i32(-1), Op.I32_EQ, refuse, Op.END,
    current, get(WANTED), Op.GLOBAL_SET, u32(pages), Op.END,
  ))
}

/** The functions with `size` and `grow` for the two instructions, and `more` functions after them. */
function rewriteCode({ source }: Module, part: Part, size: readonly number[], grow: readonly number[], more: readonly Uint8Array[]): Uint8Array[] {
  const cursor = new Cursor(source, part.from)
  const count = cursor.u32()
  const chunks: Uint8Array[] = [new Uint8Array(u32(count + more.length))]
  const instead = new Map([[Op.MEMORY_SIZE, new Uint8Array(size)], [Op.MEMORY_GROW, new Uint8Array(grow)]])
  let copied = cursor.at
  for (let left = count; left > 0; left--) {
    const start = cursor.at
    const length = cursor.u32()
    const from = cursor.at
    const changes: { readonly at: number; readonly by: Uint8Array }[] = []
    for (let locals = cursor.u32(); locals > 0; locals--) {
      cursor.skip()
      cursor.skip()
    }
    walk(cursor, (op, at) => {
      const by = instead.get(op)
      if (by) changes.push({ at, by })
    })
    if (cursor.at !== from + length) fail("a function whose end is elsewhere")
    if (changes.length === 0) continue
    chunks.push(source.subarray(copied, start), new Uint8Array(u32(changes.reduce((sum, { by }) => sum + by.length - OLD_BYTES, length))))
    copied = from
    for (const { at, by } of changes) {
      chunks.push(source.subarray(copied, at), by)
      copied = at + OLD_BYTES
    }
  }
  return chunks.concat(source.subarray(copied, part.end), more)
}

const SIZE_TYPE = [FUNCTION_TYPE, 0, 1, I32]
const GROW_TYPE = [FUNCTION_TYPE, 1, I32, 1, I32]

/** Throws for a program whose memory is not its own, or that has an instruction this file does not know. */
export function prepare(source: Uint8Array): Prepared {
  const module = new Module(source)
  const memory = module.part(Section.MEMORY)
  const code = module.part(Section.CODE)
  if (!memory || !code || module.count(Section.MEMORY, Kind.MEMORY) !== 1) fail("it needs one memory of its own")
  const cursor = new Cursor(source, memory.from)
  cursor.u32()
  const limitsAt = cursor.at
  const { flags, shape } = limits(cursor)
  if (flags & ~HAS_MAXIMUM) fail(flags & SHARED ? "a shared memory" : "a memory of another kind")
  const pages = module.count(Section.GLOBAL, Kind.GLOBAL)
  const size = module.count(Section.FUNCTION, Kind.FUNCTION)
  const grow = size + 1
  const sizeType = module.count(Section.TYPE)
  module.append(Section.TYPE, SIZE_TYPE, GROW_TYPE)
  module.append(Section.IMPORT, name(MEMORY_MODULE).concat(name(MEMORY_NAME), Kind.MEMORY, Array.from(source.subarray(limitsAt, memory.end))))
  module.append(Section.FUNCTION, u32(sizeType), u32(sizeType + 1))
  module.replace(Section.MEMORY, [])
  module.append(Section.GLOBAL, [I32, MUTABLE, Op.I32_CONST].concat(i32(shape.initial), Op.END))
  module.append(Section.EXPORT, name(PAGES).concat(Kind.GLOBAL, u32(pages)), name(SIZE).concat(Kind.FUNCTION, u32(size)), name(GROW).concat(Kind.FUNCTION, u32(grow)))
  module.replace(Section.CODE, rewriteCode(module, code, [Op.GLOBAL_GET].concat(u32(pages)), [Op.CALL].concat(u32(grow)), [sizeBody(pages), growBody(pages)]))
  return { bytes: module.bytes, shape }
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
  const sizeType = module.count(Section.TYPE)
  const through = (call: SizeCall): number[] => [Op.I32_CONST, call, Op.CALL_INDIRECT].concat(u32(sizeType + call), u32(table))
  module.append(Section.TYPE, SIZE_TYPE, GROW_TYPE)
  module.append(Section.TABLE, [FUNCREF, HAS_MAXIMUM, SIZE_CALL_COUNT, SIZE_CALL_COUNT])
  module.append(Section.EXPORT, name(SIZE_CALLS).concat(Kind.TABLE, u32(table)))
  module.replace(Section.CODE, rewriteCode(module, code, through(SizeCall.SIZE), through(SizeCall.GROW), []))
  return module.bytes
}
