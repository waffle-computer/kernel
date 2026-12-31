/** A Wasm module whose sections can get more entries, and what is found in its sections: memories, tables, globals, exports and data. */
import {
  CLEAR_BLOCK,
  type FirstMemory,
  MEMORY_IMPORT,
  type OutsideMemory,
} from "../first-memory.ts"
import { EMPTY_TABLE, ENTRY_BYTES, MOST_ENTRIES } from "../long-work.ts"
import {
  Cursor,
  fail,
  HAS_MAXIMUM,
  HEADER_BYTES,
  Kind,
  limits,
  name,
  Op,
  type Part,
  Section,
  sections,
  skipType,
  u32,
  walk,
} from "../wasm-code.ts"

export const SHARED = 2
export const MUTABLE = 1
/** Most pages a 32-bit memory can have. */
export const PAGE_LIMIT = 65536
const PAGE_BYTES = 65536
/** Before the type of a table whose entries do not begin as null, with a zero behind it. */
const WITH_FIRST_VALUE = 0x40
const WITH_FIRST_VALUE_BYTES = 2
/** With data further apart than this, a program gets a new instance for each run instead of a copy of its first memory. */
const MOST_FIRST = 1 << 26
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
export class Module {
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
  if (kind === Kind.TABLE || kind === Kind.GLOBAL) skipType(cursor)
  if (kind === Kind.MEMORY || kind === Kind.TABLE) return void limits(cursor)
  // Whether a program can change the global, or what kind of tag it is.
  if (kind === Kind.GLOBAL || kind === Kind.TAG) cursor.byte()
  if (kind !== Kind.GLOBAL) cursor.skip()
}
/** The memory that a program imports. `at` and `end` are where its limits are. */
export interface Imported {
  readonly at: number
  readonly end: number
  readonly flags: number
  readonly initial: number
  readonly most: number | undefined
}
export function importedMemory(module: Module): Imported | undefined {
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
    const { flags, initial, most } = limits(cursor)
    return { at, end: cursor.at, flags, initial, most }
  }
  return undefined
}
/** Lets a module take a shared memory of any size. What it asks for is up to the kernel. */
export function takeAnyMemory(module: Module, { at, end }: Imported): void {
  const part = module.part(Section.IMPORT)!
  const any = [SHARED | HAS_MAXIMUM, 0].concat(u32(PAGE_LIMIT))
  module.replace(Section.IMPORT, [
    module.source.subarray(part.from, at),
    new Uint8Array(any),
    module.source.subarray(end, part.end),
  ])
}
/** The memory that a program defines. `at` and `end` are where its limits are. */
export interface Defined extends OutsideMemory {
  readonly at: number
  readonly end: number
}
/** Lets the kernel make a memory that the program defines. Its number stays 0, and no other one changes. */
export function importMemory(module: Module, { at, end }: Defined): void {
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
/** A global that a program can change. */
export interface Changeable {
  readonly at: number
  readonly type: readonly number[]
  /** The instructions that make its first value. */
  readonly first: readonly number[]
}
export function changeable(module: Module): Changeable[] {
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
/** The number of the function that is exported under this name. */
export function exportedFunction(module: Module, wanted: string): number | undefined {
  const part = module.part(Section.EXPORT)
  const cursor = new Cursor(module.source, part?.from)
  for (let left = part ? cursor.u32() : 0; left > 0; left--) {
    const isWanted = cursor.name() === wanted
    const kind: Kind = cursor.byte()
    const index = cursor.u32()
    if (isWanted && kind === Kind.FUNCTION) return index
  }
  return undefined
}
const PASSIVE = 1
const WITH_NUMBER = 2
/** What the data segments put into the memory. Undefined when a segment's address is known only once the program is there. */
export function firstMemory(module: Module, pages: number): FirstMemory | undefined {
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
interface Table {
  readonly type: Uint8Array
  readonly initial: number
  /** The maximum that it may have. */
  most: number
  /** The instructions that make its first value, if it has some. */
  readonly first: Uint8Array
}
/** The module's own tables. */
function tablesOf(module: Module): Table[] {
  const { source } = module
  const part = module.part(Section.TABLE)
  const cursor = new Cursor(source, part?.from)
  return Array.from({ length: part ? cursor.u32() : 0 }, () => {
    const from = cursor.at
    const hasFirst = source[from] === WITH_FIRST_VALUE
    if (hasFirst) cursor.pass(WITH_FIRST_VALUE_BYTES)
    skipType(cursor)
    const type = source.subarray(from, cursor.at)
    const { flags, initial, most = Infinity } = limits(cursor)
    if (flags & ~HAS_MAXIMUM) fail("a table of another kind")
    const valueAt = cursor.at
    if (hasFirst) walk(cursor, () => {})
    return { type, initial, most, first: source.subarray(valueAt, cursor.at) }
  })
}
/** The tables of a module, and what they take in an instance. */
export interface Tables {
  /** The module's own, after the count of them and one more. */
  readonly section: readonly Uint8Array[]
  /** In pages, when they are as large as they can become. */
  readonly pages: number
}
/**
 * All tables of a program share `MOST_ENTRIES`. What their first sizes leave over is divided among those that it makes
 * larger, so the engine itself refuses more. `growing` has their numbers.
 */
export function smallTables(module: Module, growing: ReadonlySet<number>): Tables {
  const tables = tablesOf(module)
  const imported = module.count(Section.TABLE, Kind.TABLE) - tables.length
  const isGrowing = (_: Table, at: number): boolean => growing.has(imported + at)
  let entries = tables.reduce((sum, { initial }) => sum + initial + EMPTY_TABLE, 0)
  if (entries > MOST_ENTRIES) fail("tables that are too large")
  const some = tables.filter(isGrowing)
  const each = Math.floor((MOST_ENTRIES - entries) / some.length)
  for (const table of some) {
    table.most = Math.min(table.most, table.initial + each)
    entries += table.most - table.initial
  }
  const section = tables.flatMap(({ type, initial, most, first }): Uint8Array[] => [
    type,
    new Uint8Array([HAS_MAXIMUM].concat(u32(initial), u32(Math.min(most, MOST_ENTRIES)))),
    first,
  ])
  const count: Uint8Array = new Uint8Array(u32(tables.length + 1))
  return {
    section: [count].concat(section),
    pages: Math.ceil((entries * ENTRY_BYTES) / PAGE_BYTES),
  }
}
