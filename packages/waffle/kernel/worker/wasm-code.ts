/** Reads the parts of a Wasm module that the kernel changes: LEB numbers, sections, and the instructions of a body. */

export enum Section {
  CUSTOM = 0,
  TYPE = 1,
  IMPORT = 2,
  FUNCTION = 3,
  TABLE = 4,
  MEMORY = 5,
  GLOBAL = 6,
  EXPORT = 7,
  START = 8,
  ELEMENT = 9,
  CODE = 10,
  DATA = 11,
  DATA_COUNT = 12,
  TAG = 13,
}
export enum Kind {
  FUNCTION = 0,
  TABLE = 1,
  MEMORY = 2,
  GLOBAL = 3,
  TAG = 4,
}
export enum Op {
  UNREACHABLE = 0x00,
  BLOCK = 0x02,
  LOOP = 0x03,
  IF = 0x04,
  ELSE = 0x05,
  THROW = 0x08,
  THROW_REF = 0x0a,
  END = 0x0b,
  BR = 0x0c,
  BR_IF = 0x0d,
  BR_TABLE = 0x0e,
  CALL = 0x10,
  CALL_INDIRECT = 0x11,
  RETURN_CALL = 0x12,
  RETURN_CALL_INDIRECT = 0x13,
  TRY_TABLE = 0x1f,
  DROP = 0x1a,
  SELECT = 0x1b,
  SELECT_TYPED = 0x1c,
  LOCAL_GET = 0x20,
  LOCAL_SET = 0x21,
  LOCAL_TEE = 0x22,
  GLOBAL_GET = 0x23,
  GLOBAL_SET = 0x24,
  TABLE_SET = 0x26,
  I32_LOAD8_U = 0x2d,
  MEMORY_SIZE = 0x3f,
  MEMORY_GROW = 0x40,
  I32_CONST = 0x41,
  F32_CONST = 0x43,
  F64_CONST = 0x44,
  I32_EQZ = 0x45,
  I32_EQ = 0x46,
  I32_NE = 0x47,
  I32_LT_U = 0x49,
  I32_GT_U = 0x4b,
  I32_GE_U = 0x4f,
  I32_ADD = 0x6a,
  I32_SUB = 0x6b,
  I32_OR = 0x72,
  I32_SHL = 0x74,
  I32_SHR_U = 0x76,
  REF_NULL = 0xd0,
  RETURN = 0x0f,
  NOP = 0x01,
  MISC = 0xfc,
  SIMD = 0xfd,
  ATOMIC = 0xfe,
}
export enum Misc {
  MEMORY_INIT = 8,
  DATA_DROP = 9,
  MEMORY_COPY = 10,
  MEMORY_FILL = 11,
  TABLE_INIT = 12,
  ELEM_DROP = 13,
  TABLE_COPY = 14,
  TABLE_GROW = 15,
  TABLE_FILL = 17,
}
export enum Atomic {
  NOTIFY = 0x00,
  FENCE = 0x03,
}
export enum Simd {
  LOAD = 0x00,
  STORE = 0x0b,
  OR = 0x50,
  ANY_TRUE = 0x53,
}
export const I32 = 0x7f
export const FUNCREF = 0x70
export const VOID = 0x40
export const HEADER_BYTES = 8
/** For the engine a byte order mark at the beginning belongs to the name. */
const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true })

export function fail(reason: string): never {
  throw new WebAssembly.CompileError(`cannot prepare the program: ${reason}`)
}

/** A number of 32 bits is over before this one. A byte has seven of its bits. */
const TOO_MANY_BITS = 35
const endless = (): never => fail("it has a number without an end")

/**
 * Behind the end of its bytes a number fails, and so does one that is too long. Bytes that are no program could keep a loop
 * going for ever otherwise, and with it the whole Worker.
 */
export class Cursor {
  constructor(
    readonly bytes: Uint8Array,
    public at = 0,
  ) {}
  byte(): number {
    return this.bytes[this.at++]!
  }
  u32(): number {
    let value = 0
    for (let shift = 0; shift < TOO_MANY_BITS; shift += 7) {
      const byte = this.bytes[this.at++]!
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
    }
    return endless()
  }
  /** A signed number. */
  i32(): number {
    let value = 0
    for (let shift = 0; shift < TOO_MANY_BITS;) {
      const byte = this.bytes[this.at++]!
      value |= (byte & 0x7f) << shift
      shift += 7
      if (byte < 0x80) return shift < 32 && byte & 0x40 ? value | (-1 << shift) : value
    }
    return endless()
  }
  /** Skip any LEB number. */
  skip(): void {
    let byte: number | undefined
    do byte = this.bytes[this.at++]
    while (byte! >= 0x80)
    if (byte === undefined) endless()
  }
  pass(bytes: number): void {
    this.at += bytes
  }
  name(): string {
    const length = this.u32()
    this.at += length
    return UTF8.decode(this.bytes.subarray(this.at - length, this.at))
  }
}

export function u32(value: number): number[] {
  const bytes: number[] = []
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80)
    value >>>= 7
  }
  bytes.push(value)
  return bytes
}
export function i32(value: number): number[] {
  const bytes: number[] = []
  for (;;) {
    const byte = value & 0x7f
    value >>= 7
    const done = (value === 0 && !(byte & 0x40)) || (value === -1 && (byte & 0x40) !== 0)
    bytes.push(done ? byte : byte | 0x80)
    if (done) return bytes
  }
}
export function name(text: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(text))
  return u32(bytes.length).concat(bytes)
}

export function joined(parts: readonly ArrayLike<number>[]): Uint8Array<ArrayBuffer> {
  const whole = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0))
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.length
  }
  return whole
}

/** A function's body: its length, how many locals it has, and its instructions. */
export const body = (code: readonly number[]): Uint8Array =>
  new Uint8Array(u32(code.length).concat(code))
export const get = (local: number): number[] => [Op.LOCAL_GET, local]

/** How large a memory or a table is at first and at most. */
export interface Limits {
  readonly flags: number
  readonly initial: number
  readonly most: number | undefined
}
export const HAS_MAXIMUM = 1
export function limits(cursor: Cursor): Limits {
  const flags = cursor.byte()
  const initial = cursor.u32()
  return { flags, initial, most: flags & HAS_MAXIMUM ? cursor.u32() : undefined }
}

export interface Part {
  readonly id: Section
  readonly from: number
  readonly end: number
}
export function sections(bytes: Uint8Array): Part[] {
  const cursor = new Cursor(bytes, HEADER_BYTES)
  const parts: Part[] = []
  while (cursor.at < bytes.length) {
    const id: Section = cursor.byte()
    const size = cursor.u32()
    parts.push({ id, from: cursor.at, end: cursor.at + size })
    cursor.at += size
  }
  return parts
}
/** Far more than compilers write: up to 26 were found, half of them with debug information. */
const MOST_SECTIONS = 1000
const LEB_BITS = 7
const MOST_LEB_BITS = 35
/**
 * The same for bytes of which nobody knows whether they are a module at all. It comes to an end whatever they are, and the last
 * section may end behind them. Undefined when there are too many.
 */
export function sectionsOfStranger(bytes: Uint8Array): Part[] | undefined {
  const parts: Part[] = []
  let at = HEADER_BYTES
  while (at < bytes.length) {
    if (parts.length === MOST_SECTIONS) return undefined
    const id: Section = bytes[at++]!
    let size = 0
    for (let shift = 0, more = true; more && shift < MOST_LEB_BITS; shift += LEB_BITS) {
      const byte = bytes[at++] ?? 0
      size += (byte & 0x7f) * 2 ** shift
      more = byte > 0x7f
    }
    parts.push({ id, from: at, end: at + size })
    at += size
  }
  return parts
}

const BLOCK_TYPE_SIGN = 0x40
const TYPED_REFS: ReadonlySet<number> = new Set([0x63, 0x64])
/** Skip a value type, or the type of a block. */
export function skipType(cursor: Cursor): void {
  const byte = cursor.bytes[cursor.at]!
  if (byte < 0x80 && byte & BLOCK_TYPE_SIGN) {
    cursor.at++
    if (TYPED_REFS.has(byte)) cursor.skip()
    return
  }
  cursor.skip()
}
const MULTI_MEMORY = 0x40
function memoryArgument(cursor: Cursor): void {
  if (cursor.u32() & MULTI_MEMORY) fail("several memories")
  cursor.skip()
}

/** Clauses of a `try_table` from this number on have no tag. */
const NO_CATCH_TAG = 2
const F32_BYTES = 4
const F64_BYTES = 8
const V128_BYTES = 16
/** Tell `see` where each clause goes. */
export function tryTable(cursor: Cursor, see: (label: number) => void = () => {}): void {
  skipType(cursor)
  for (let left = cursor.u32(); left > 0; left--) {
    if (cursor.byte() < NO_CATCH_TAG) cursor.skip()
    see(cursor.u32())
  }
}
export function branchTable(cursor: Cursor, see: (label: number) => void = () => {}): void {
  for (let left = cursor.u32(); left >= 0; left--) see(cursor.u32())
}
function simd(cursor: Cursor): void {
  const op = cursor.u32()
  if (op <= Simd.STORE || op === 0x5c || op === 0x5d) return memoryArgument(cursor)
  if (op === 0x0c || op === 0x0d) return void (cursor.at += V128_BYTES)
  if (op >= 0x15 && op <= 0x22) return void cursor.at++
  if (op < 0x54 || op > 0x5b) return
  memoryArgument(cursor)
  cursor.at++
}
/** Immediates of the bulk and table instructions. The conversions before them have none. */
const MISC_IMMEDIATES: Readonly<Record<number, number>> = {
  8: 2,
  9: 1,
  10: 2,
  11: 1,
  12: 2,
  13: 1,
  14: 2,
  15: 1,
  16: 1,
  17: 1,
}

/** How many LEB numbers follow, for the plain instructions that have any. */
const IMMEDIATES = new Uint8Array(256)
for (const op of [
  0x08, 0x0c, 0x0d, 0x10, 0x12, 0x14, 0x15, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x3f, 0x40,
  0x41, 0x42, 0xd2,
])
  IMMEDIATES[op] = 1
for (const op of [0x11, 0x13]) IMMEDIATES[op] = 2
/** Instructions with nothing after them. */
const BARE = new Uint8Array(256)
for (const op of [0x00, 0x01, 0x05, 0x0a, 0x0f, 0x1a, 0x1b, 0xd1]) BARE[op] = 1
for (let op = 0x45; op <= 0xc4; op++) BARE[op] = 1

/** No constant right before an instruction. */
export const NOT_CONSTANT = -1
/**
 * Walk one expression up to its last `end`, and tell `see` about each instruction that may matter: memory sizes, tables
 * and everything with a prefix. `at` is where the instruction begins, and `sub` the number after a prefix. `constant` is
 * where the `i32.const` begins that comes right before a bulk instruction, and so says how much it does. `each` hears of
 * all instructions, before they are read. In `see` the cursor is at the end of the instruction.
 */
export function walk(
  cursor: Cursor,
  see: (op: number, at: number, sub: number, constant: number) => void,
  each?: (op: number, at: number) => void,
): void {
  let depth = 0
  let constant = 0
  let constantEnd = NOT_CONSTANT
  for (;;) {
    const at = cursor.at
    const op = cursor.byte()
    if (each) each(op, at)
    if (BARE[op]) continue
    if (IMMEDIATES[op]) {
      for (let left = IMMEDIATES[op]!; left > 0; left--) cursor.skip()
      if (op === Op.I32_CONST) {
        constant = at
        constantEnd = cursor.at
      } else if (op === Op.MEMORY_SIZE || op === Op.MEMORY_GROW || op === Op.TABLE_SET)
        see(op, at, 0, NOT_CONSTANT)
      continue
    }
    if (op === Op.END) {
      if (depth-- === 0) return
      continue
    }
    if (op >= 0x28 && op <= 0x3e) {
      memoryArgument(cursor)
      continue
    }
    switch (op) {
      case Op.BLOCK:
      case Op.LOOP:
      case Op.IF:
        skipType(cursor)
        depth++
        break
      case Op.TRY_TABLE:
        tryTable(cursor)
        depth++
        break
      case Op.BR_TABLE:
        branchTable(cursor)
        break
      case Op.SELECT_TYPED:
        for (let left = cursor.u32(); left > 0; left--) skipType(cursor)
        break
      case Op.F32_CONST:
        cursor.at += F32_BYTES
        break
      case Op.F64_CONST:
        cursor.at += F64_BYTES
        break
      case Op.REF_NULL:
        cursor.skip()
        break
      case Op.MISC: {
        const sub = cursor.u32()
        for (let left = MISC_IMMEDIATES[sub] ?? 0; left > 0; left--) cursor.skip()
        see(op, at, sub, constantEnd === at ? constant : NOT_CONSTANT)
        break
      }
      case Op.SIMD:
        simd(cursor)
        break
      case Op.ATOMIC: {
        const sub = cursor.u32()
        if (sub === Atomic.FENCE) cursor.at++
        else memoryArgument(cursor)
        if (sub === Atomic.NOTIFY) see(op, at, sub, NOT_CONSTANT)
        break
      }
      default:
        fail(`instruction 0x${op.toString(16)}`)
    }
  }
}
