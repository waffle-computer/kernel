/** Reads what the merge has to know about a module that `checkLinkPlan` and the engine have accepted. */
import type { CheckedMember } from "../../link/check.ts"
import { invalid } from "../../link/metadata.ts"
import { Cursor, type Kind, Op, type Part, Section, sections } from "../worker/wasm-code.ts"

const NOTHING = new Uint8Array([0])
const HAS_MAXIMUM = 1
const TYPE_BYTES = 1
/** Says that a table has functions, where no other kind is possible. */
const KIND_BYTES = 1
/** Why a core is refused. A linker writes one number there. */
export const COMPUTED = "it fills its table from a place that has to be computed"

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
  }
  part(id: Section): Part | undefined {
    return this.parts.get(id)
  }
  /** At the number of entries. A section that is absent has none. */
  cursor(id: Section): Cursor {
    const part = this.parts.get(id)
    return part ? new Cursor(this.bytes, part.from) : new Cursor(NOTHING)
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
      const { base, offset } = this.place(cursor)
      return { mutable, base, value: offset }
    })
  }
  /** The size of its one table. */
  table(): { readonly initial: number; readonly maximum: number | undefined } {
    const cursor = this.cursor(Section.TABLE)
    cursor.skip()
    cursor.pass(TYPE_BYTES)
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
      if (kind > ElementKind.DECLARED) invalid(this.id, "it fills its table with expressions")
      if (kind === ElementKind.ACTIVE_IN) cursor.skip()
      const { base, offset } = isActive(kind) ? this.place(cursor) : NOWHERE
      if (kind !== ElementKind.ACTIVE) cursor.pass(KIND_BYTES)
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
      if (kind === DataKind.ACTIVE_IN) cursor.skip()
      const { offset } = kind === DataKind.PASSIVE ? NOWHERE : this.place(cursor)
      const length = cursor.u32()
      cursor.pass(length)
      return { kind, offset, bytes: this.bytes.subarray(cursor.at - length, cursor.at) }
    })
  }
  /** A constant, a global, or the sum of one of each. Only a core's elements can have something else here. */
  private place(cursor: Cursor): Place {
    let base: number | undefined
    let offset: number | undefined
    for (let op = cursor.byte(); op !== Op.END; op = cursor.byte()) {
      if (op === Op.GLOBAL_GET && base === undefined) base = cursor.u32()
      else if (op === Op.I32_CONST && offset === undefined) offset = cursor.i32()
      else if (op !== Op.I32_ADD) invalid(this.id, COMPUTED)
    }
    return { base, offset: offset ?? 0 }
  }
}
const NOWHERE: Place = { base: undefined, offset: 0 }
