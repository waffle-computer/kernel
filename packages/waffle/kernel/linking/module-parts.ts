/** Reads what the merge has to know about a module that `checkLinkPlan` has let through. */
import type { CheckedMember } from "../../link/check.ts"
import {
  type Cursor,
  fail,
  type Kind,
  Op,
  type Part,
  Section,
  sections,
} from "../worker/wasm-code.ts"
import { CarefulCursor } from "./careful-cursor.ts"

const NOTHING = new Uint8Array([0])
const HAS_MAXIMUM = 1
const HAS_FIRST_VALUES = 0x40
const TYPE_BYTES = 1

export interface Export {
  readonly name: string
  readonly kind: Kind
  readonly index: number
}
/** All are of type i32. */
export interface DefinedGlobal {
  readonly mutable: number
  /** The global that its first value counts from, if there is one. */
  readonly base: number | undefined
  readonly value: number
}
export enum ElementKind {
  ACTIVE = 0,
  PASSIVE = 1,
  ACTIVE_IN = 2,
  DECLARED = 3,
}
export const isActive = (kind: ElementKind): boolean =>
  kind === ElementKind.ACTIVE || kind === ElementKind.ACTIVE_IN
/** Functions for the table. */
export interface Elements {
  readonly kind: ElementKind
  /** Of an active one: the global that its place counts from, if there is one, and the rest. */
  readonly base: number | undefined
  readonly offset: number
  readonly functions: readonly number[]
}
export enum DataKind {
  ACTIVE = 0,
  PASSIVE = 1,
  ACTIVE_IN = 2,
}
export interface DataSegment {
  readonly kind: DataKind
  readonly offset: number
  readonly bytes: Uint8Array
}
interface Place {
  readonly base: number | undefined
  readonly offset: number
}

export class ModuleParts {
  private readonly parts: ReadonlyMap<Section, Part>
  readonly id: string
  readonly bytes: Uint8Array
  constructor({ id, source }: CheckedMember) {
    this.id = id
    this.bytes = source
    this.parts = new Map(
      sections(source)
        .filter(({ id }) => id !== Section.CUSTOM)
        .map((part) => [part.id, part]),
    )
    // The new module counts its data itself, and would hide that some is missing.
    if (
      this.part(Section.DATA_COUNT) &&
      this.count(Section.DATA_COUNT) !== this.count(Section.DATA)
    )
      fail("a data section that isn't whole")
  }
  part(id: Section): Part | undefined {
    return this.parts.get(id)
  }
  /** At the number of entries. A section that is absent has none. */
  cursor(id: Section): Cursor {
    const part = this.parts.get(id)
    return part ? new CarefulCursor(this.bytes, part.from) : new CarefulCursor(NOTHING)
  }
  count(id: Section): number {
    return this.cursor(id).u32()
  }
  /** Everything after the number of entries. */
  entries(id: Section): Uint8Array {
    const part = this.parts.get(id)
    if (!part) return NOTHING.subarray(1)
    const cursor = this.cursor(id)
    cursor.skip()
    return this.bytes.subarray(cursor.at, part.end)
  }
  private each<T>(id: Section, read: (cursor: Cursor) => T): T[] {
    const cursor = this.cursor(id)
    return Array.from({ length: cursor.u32() }, () => read(cursor))
  }
  /** The types of its own functions. */
  functionTypes(): number[] {
    return this.each(Section.FUNCTION, (cursor) => cursor.u32())
  }
  exports(): Export[] {
    return this.each(Section.EXPORT, (cursor) => ({
      name: cursor.name(),
      kind: cursor.byte(),
      index: cursor.u32(),
    }))
  }
  globals(): DefinedGlobal[] {
    return this.each(Section.GLOBAL, (cursor) => {
      cursor.pass(TYPE_BYTES)
      const mutable = cursor.byte()
      const { base, offset } = place(cursor)
      return { mutable, base, value: offset }
    })
  }
  /** The size of its one table. */
  table(): { readonly initial: number; readonly maximum: number | undefined } {
    const cursor = this.cursor(Section.TABLE)
    cursor.skip()
    if (cursor.byte() === HAS_FIRST_VALUES) fail("a table with a first value")
    const flags = cursor.u32()
    const initial = cursor.u32()
    return { initial, maximum: flags & HAS_MAXIMUM ? cursor.u32() : undefined }
  }
  /** How many pages its memory has at first. */
  memoryPages(): number {
    const cursor = this.cursor(Section.MEMORY)
    cursor.skip()
    cursor.skip()
    return cursor.u32()
  }
  elements(): Elements[] {
    return this.each(Section.ELEMENT, (cursor) => {
      const kind: ElementKind = cursor.u32()
      if (kind > ElementKind.DECLARED) fail("a table that is filled by expressions")
      if (kind === ElementKind.ACTIVE_IN && cursor.u32() !== 0) fail("a second table")
      const { base, offset } = isActive(kind) ? place(cursor) : NOWHERE
      if (kind !== ElementKind.ACTIVE && cursor.byte() !== 0) fail("a table of another kind")
      return {
        kind,
        base,
        offset,
        functions: Array.from({ length: cursor.u32() }, () => cursor.u32()),
      }
    })
  }
  data(): DataSegment[] {
    return this.each(Section.DATA, (cursor) => {
      const kind: DataKind = cursor.u32()
      if (kind === DataKind.ACTIVE_IN && cursor.u32() !== 0) fail("a second memory")
      const { offset } = kind === DataKind.PASSIVE ? NOWHERE : place(cursor)
      const length = cursor.u32()
      cursor.pass(length)
      return { kind, offset, bytes: this.bytes.subarray(cursor.at - length, cursor.at) }
    })
  }
}
const NOWHERE: Place = { base: undefined, offset: 0 }
/** A constant, a global, or a global and a constant. `checkLinkPlan` has refused everything else. */
function place(cursor: Cursor): Place {
  let base: number | undefined
  let offset = 0
  for (let op = cursor.byte(); op !== Op.END; op = cursor.byte()) {
    if (op === Op.GLOBAL_GET) base = cursor.u32()
    else if (op === Op.I32_CONST) offset = cursor.i32()
    else if (op !== Op.I32_ADD) fail("a first value that has to be computed")
  }
  return { base, offset }
}
