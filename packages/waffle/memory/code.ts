import {
  WASM_BLOCK_VOID,
  WASM_F32_BYTES,
  WASM_F64_BYTES,
  WASM_V128_BYTES,
  WasmAtomic,
  WasmCatch,
  WasmOp,
  WasmMisc,
  WasmSimd,
  WasmValType,
} from "./wasm-format.js"

/** Scan instructions of validated modules without treating immediates as opcodes. */
export class Cursor {
  at = 0
  constructor(
    readonly bytes: Uint8Array,
    readonly invalid: (reason: string) => never,
  ) {}
  byte(): number {
    const value = this.bytes[this.at++]
    if (value === undefined) this.invalid("truncated code section")
    return value
  }
  expect(...values: number[]): void {
    for (const value of values) {
      if (this.byte() !== value) this.invalid("unexpected instruction")
    }
  }
  index(expected: number): void {
    if (this.leb() !== expected) this.invalid("unexpected index")
  }
  /** Signed i32 immediate, viewed as an unsigned address or bit pattern. */
  i32(): number {
    const start = this.at
    const value = this.leb()
    const shift = (this.at - start) * 7
    if (shift >= 32 || !(this.bytes[this.at - 1]! & 0x40)) return value >>> 0
    return (value - 2 ** shift) >>> 0
  }
  leb(): number {
    let result = 0
    for (let shift = 0; ; shift += 7) {
      const value = this.byte()
      if (shift < 32) result += (value & 0x7f) * 2 ** shift
      if (value < 0x80) return result
      if (shift > 63) this.invalid("invalid LEB128 in code section")
    }
  }
  skip(count: number): void {
    if (this.at + count > this.bytes.length) this.invalid("truncated code section")
    this.at += count
  }
}

const SINGLE_BYTE_BLOCK_TYPES = new Set<number>([
  WASM_BLOCK_VOID,
  WasmValType.I32,
  WasmValType.I64,
  WasmValType.F32,
  WasmValType.F64,
  WasmValType.V128,
  WasmValType.FuncRef,
  WasmValType.ExternRef,
])
// 0xd1 ref.is_null, 0xd3 ref.eq, 0xd4 ref.as_non_null carry no immediate.
const NO_IMMEDIATE = new Set([
  0x00, 0x01, 0x05, 0x0a, 0x0b, 0x0f, 0x19, 0x1a, 0x1b, 0xd1, 0xd3, 0xd4,
])
// 0xd2 ref.func takes a function index; 0xd5 br_on_null and 0xd6 br_on_non_null take a label.
const ONE_INDEX = new Set([
  0x07, 0x08, 0x09, 0x0c, 0x0d, 0x10, 0x12, 0x14, 0x15, 0x18, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25,
  0x26, 0xd2, 0xd5, 0xd6,
])

function blockType(cursor: Cursor): void {
  if (SINGLE_BYTE_BLOCK_TYPES.has(cursor.bytes[cursor.at]!)) cursor.skip(1)
  else cursor.leb()
}
function memarg(cursor: Cursor): void {
  const flags = cursor.leb()
  if (flags & 0x40) cursor.leb()
  cursor.leb()
}
function valueType(cursor: Cursor): void {
  const type = cursor.byte()
  if (type === WasmValType.RefNull || type === WasmValType.Ref) cursor.leb()
}

// 0xfc sub-opcode -> number of LEB immediates (memory.init carries data + memory index).
const BULK_IMMEDIATES = [0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 2, 1, 2, 1, 2, 1, 1, 1]

export interface CodePolicy {
  readonly start: number
  readonly template?: number
}

function bulk(cursor: Cursor, policy?: CodePolicy): void {
  const sub = cursor.leb()
  if (policy && sub === WasmMisc.MemoryInit) {
    if (cursor.leb() !== policy.template) cursor.invalid("unexpected memory.init")
    cursor.leb()
    return
  }
  if (
    policy &&
    (sub === WasmMisc.DataDrop ||
      sub === WasmMisc.TableInit ||
      sub === WasmMisc.TableCopy ||
      sub === WasmMisc.TableFill ||
      sub === WasmMisc.TableGrow)
  )
    cursor.invalid("mutable segment or table")
  const count = BULK_IMMEDIATES[sub]
  if (count === undefined) cursor.invalid(`unsupported opcode 0xfc:${sub}`)
  for (let index = 0; index < count; index++) cursor.leb()
}
function simd(cursor: Cursor): void {
  const sub = cursor.leb()
  if (sub <= WasmSimd.MemoryLast || sub === WasmSimd.LoadZero32 || sub === WasmSimd.LoadZero64)
    memarg(cursor)
  else if (sub === WasmSimd.V128Const || sub === WasmSimd.Shuffle) cursor.skip(WASM_V128_BYTES)
  else if (sub >= WasmSimd.LaneFirst && sub <= WasmSimd.LaneLast) cursor.skip(1)
  else if (sub >= WasmSimd.LoadLaneFirst && sub <= WasmSimd.LoadLaneLast) {
    memarg(cursor)
    cursor.skip(1)
  } else if (sub > WasmSimd.Last) cursor.invalid(`unsupported opcode 0xfd:${sub}`)
}
function atomic(cursor: Cursor, policy?: CodePolicy): void {
  const sub = cursor.leb()
  if (policy && (sub === WasmAtomic.Wait32 || sub === WasmAtomic.Wait64))
    cursor.invalid("unsupervised wait")
  if (sub === WasmAtomic.Fence) cursor.skip(1)
  else if (sub <= WasmAtomic.Wait64 || (sub >= WasmAtomic.LoadFirst && sub <= WasmAtomic.RmwLast))
    memarg(cursor)
  else cursor.invalid(`unsupported opcode 0xfe:${sub}`)
}

function checkReference(cursor: Cursor, opcode: number, policy: CodePolicy): boolean {
  if (opcode === WasmOp.TableSet) cursor.invalid("mutable table")
  if (opcode !== WasmOp.Call && opcode !== WasmOp.RefFunc && opcode !== WasmOp.ReturnCall)
    return false
  if (cursor.leb() === policy.start) cursor.invalid("re-entered initializer")
  return true
}

/** Returns false at the first memory.grow; throws on an undecodable instruction. */
export function instruction(cursor: Cursor, policy?: CodePolicy): boolean {
  const opcode = cursor.byte()
  if (opcode === WasmOp.MemoryGrow) {
    cursor.leb()
    return false
  }
  if (policy && checkReference(cursor, opcode, policy)) return true
  if (NO_IMMEDIATE.has(opcode) || (opcode >= WasmOp.NumericFirst && opcode <= WasmOp.NumericLast))
    return true
  if (ONE_INDEX.has(opcode)) cursor.leb()
  else if (opcode >= WasmOp.Block && opcode <= WasmOp.LegacyTry) blockType(cursor)
  else if (opcode >= WasmOp.LoadFirst && opcode <= WasmOp.StoreLast) memarg(cursor)
  else if (
    opcode === WasmOp.MemorySize ||
    opcode === WasmOp.CallIndirect ||
    opcode === WasmOp.ReturnCallIndirect
  ) {
    cursor.leb()
    if (opcode !== WasmOp.MemorySize) cursor.leb()
  } else if (opcode === WasmOp.BrTable) {
    for (let count = cursor.leb(); count >= 0; count--) cursor.leb()
  } else if (opcode === WasmOp.SelectTyped) {
    for (let count = cursor.leb(); count > 0; count--) valueType(cursor)
  } else if (opcode === WasmOp.TryTable) tryTable(cursor)
  else if (opcode === WasmOp.I32Const || opcode === WasmOp.I64Const || opcode === WasmOp.RefNull)
    cursor.leb()
  else if (opcode === WasmOp.F32Const || opcode === WasmOp.F64Const)
    cursor.skip(opcode === WasmOp.F32Const ? WASM_F32_BYTES : WASM_F64_BYTES)
  else if (opcode === WasmOp.PrefixMisc) bulk(cursor, policy)
  else if (opcode === WasmOp.PrefixSimd) simd(cursor)
  else if (opcode === WasmOp.PrefixAtomic) atomic(cursor, policy)
  else cursor.invalid(`unsupported opcode 0x${opcode.toString(16)}`)
  return true
}
function tryTable(cursor: Cursor): void {
  blockType(cursor)
  for (let count = cursor.leb(); count > 0; count--) {
    const kind = cursor.byte()
    if (kind <= WasmCatch.CatchRef) cursor.leb()
    cursor.leb()
  }
}

export function skipLocals(code: Cursor): void {
  for (let groups = code.leb(); groups > 0; groups--) {
    code.leb()
    valueType(code)
  }
}
