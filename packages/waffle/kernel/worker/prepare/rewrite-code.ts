/** Puts other instructions in the place of some, in all functions of a program. */
import { BYTES_PER_INSTRUCTION, LongWays, MANY_LOCALS, MOST, MOST_LOCALS } from "../long-code.ts"
import { COUNTED, ENTRY_SHIFT, INSTEAD, MOST_UNCOUNTED, Work } from "../long-work.ts"
import {
  Cursor,
  fail,
  i32,
  Misc,
  NOT_CONSTANT,
  Op,
  type Part,
  Section,
  skipType,
  u32,
  walk,
} from "../wasm-code.ts"
import type { Module } from "./wasm-module.ts"

const WORK_COUNT = Object.values(Work).filter((value) => typeof value === "number").length
/** What was found in the functions while they were changed. */
export interface Code {
  /** The functions, one after the other, without their number. */
  readonly chunks: readonly Uint8Array[]
  /** Whether a function changes a table, or drops a segment, which no reset puts back. */
  readonly lasting: boolean
  /** Whether one has an instruction that can take long. */
  readonly long: boolean
  /** The numbers of the tables that one makes larger. */
  readonly growing: ReadonlySet<number>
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
export const sizes =
  (size: readonly number[], grow: readonly number[]): Replace =>
  (op) => {
    if (op === Op.MEMORY_SIZE) return size
    return op === Op.MEMORY_GROW ? grow : undefined
  }
/** The same for a shared memory. `wake` gets the instruction's offset as one more argument. */
export const shares =
  (size: readonly number[], grow: readonly number[], wake: readonly number[]): Replace =>
  (op, sub, cursor, at) => {
    if (op === Op.ATOMIC) return [Op.I32_CONST].concat(i32(offsetOf(cursor, at)), wake)
    // Segments stay, so that the start function can run again.
    if (op === Op.MISC && sub === Misc.DATA_DROP)
      return Array.from({ length: cursor.at - at }, () => Op.NOP)
    return sizes(size, grow)(op, sub, cursor, at)
  }
/** The table that the `table.grow` at `at` makes larger. */
function grownBy({ bytes }: Cursor, at: number): number {
  const cursor = new Cursor(bytes, at + 1)
  cursor.skip()
  return cursor.u32()
}
/** The offset of an atomic instruction. */
function offsetOf({ bytes }: Cursor, at: number): number {
  const cursor = new Cursor(bytes, at + 1)
  cursor.skip()
  cursor.skip()
  return cursor.u32() | 0
}
/** The functions with other instructions for some. */
export function rewriteCode(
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
  const growing = new Set<number>()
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
        if (op !== Op.MISC) return
        measure(at, sub, constant)
        if (sub === Misc.TABLE_GROW) growing.add(grownBy(cursor, at))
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
  return { chunks: chunks.concat(source.subarray(copied, part.end)), lasting, long, growing }
}
/** Put the changed functions in, with `more` after them. */
export function replaceCode(module: Module, { chunks }: Code, more: readonly Uint8Array[]): void {
  const count: Uint8Array = new Uint8Array(u32(module.count(Section.CODE) + more.length))
  module.replace(Section.CODE, [count].concat(chunks, more))
}
