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

const BYTE_TABLE_LENGTH = 256
const LEB_CONTINUATION = 0x80
const LEB_PAYLOAD_MASK = 0x7f
const LEB_SIGN_BIT = 0x40
const LEB_SHIFT_STEP = 7
const LEB_BITWISE_SHIFT_LIMIT = 28
const LEB_FIFTH_BYTE_FACTOR = 0x1000_0000
const LEB_I32_BITS = 32
const LEB_MAX_SHIFT = 63
const MEMARG_MEMORY_INDEX_FLAG = 0x40
const FLAG_PRESENT = 1
const GROW_SENTINEL = -1

const ExtraWasmOp = Object.freeze({
  LegacyCatch: 0x07,
  LegacyRethrow: 0x09,
  CallRef: 0x14,
  ReturnCallRef: 0x15,
  LegacyDelegate: 0x18,
  LegacyCatchAll: 0x19,
  RefEq: 0xd3,
  RefAsNonNull: 0xd4,
  BrOnNull: 0xd5,
  BrOnNonNull: 0xd6,
} as const)

const CodeError = Object.freeze({
  Truncated: "truncated code section",
  UnexpectedInstruction: "unexpected instruction",
  UnexpectedIndex: "unexpected index",
  InvalidLeb: "invalid LEB128 in code section",
  UnexpectedMemoryInit: "unexpected memory.init",
  MutableSegmentOrTable: "mutable segment or table",
  UnsupervisedWait: "unsupervised wait",
  MutableTable: "mutable table",
  ReenteredInitializer: "re-entered initializer",
} as const)

const OpKind = Object.freeze({
  Invalid: 0,
  None: 1,
  Leb1: 2,
  MemArg: 3,
  Block: 4,
  CallRef: 5,
  Skip4: 6,
  Skip8: 7,
  Leb2: 8,
  TableSet: 9,
  MemoryGrow: 10,
  BrTable: 11,
  SelectTyped: 12,
  TryTable: 13,
  Misc: 14,
  Simd: 15,
  Atomic: 16,
} as const)

function buildOpcodeTable(): Uint8Array {
  const table = new Uint8Array(BYTE_TABLE_LENGTH)
  const noImmediate = [
    WasmOp.Unreachable,
    WasmOp.Nop,
    WasmOp.Else,
    WasmOp.ThrowRef,
    WasmOp.End,
    WasmOp.Return,
    ExtraWasmOp.LegacyCatchAll,
    WasmOp.Drop,
    WasmOp.Select,
    WasmOp.RefIsNull,
    ExtraWasmOp.RefEq,
    ExtraWasmOp.RefAsNonNull,
  ]
  for (const op of noImmediate) table[op] = OpKind.None
  table.fill(OpKind.None, WasmOp.NumericFirst, WasmOp.NumericLast + 1)

  const oneLeb = [
    ExtraWasmOp.LegacyCatch,
    WasmOp.Throw,
    ExtraWasmOp.LegacyRethrow,
    WasmOp.Br,
    WasmOp.BrIf,
    ExtraWasmOp.CallRef,
    ExtraWasmOp.ReturnCallRef,
    ExtraWasmOp.LegacyDelegate,
    WasmOp.LocalGet,
    WasmOp.LocalSet,
    WasmOp.LocalTee,
    WasmOp.GlobalGet,
    WasmOp.GlobalSet,
    WasmOp.TableGet,
    WasmOp.MemorySize,
    WasmOp.I32Const,
    WasmOp.I64Const,
    WasmOp.RefNull,
    ExtraWasmOp.BrOnNull,
    ExtraWasmOp.BrOnNonNull,
  ]
  for (const op of oneLeb) table[op] = OpKind.Leb1

  table[WasmOp.Block] = OpKind.Block
  table[WasmOp.Loop] = OpKind.Block
  table[WasmOp.If] = OpKind.Block
  table[WasmOp.LegacyTry] = OpKind.Block
  table.fill(OpKind.MemArg, WasmOp.LoadFirst, WasmOp.StoreLast + 1)
  table[WasmOp.Call] = OpKind.CallRef
  table[WasmOp.ReturnCall] = OpKind.CallRef
  table[WasmOp.RefFunc] = OpKind.CallRef
  table[WasmOp.CallIndirect] = OpKind.Leb2
  table[WasmOp.ReturnCallIndirect] = OpKind.Leb2
  table[WasmOp.TableSet] = OpKind.TableSet
  table[WasmOp.MemoryGrow] = OpKind.MemoryGrow
  table[WasmOp.BrTable] = OpKind.BrTable
  table[WasmOp.SelectTyped] = OpKind.SelectTyped
  table[WasmOp.TryTable] = OpKind.TryTable
  table[WasmOp.F32Const] = OpKind.Skip4
  table[WasmOp.F64Const] = OpKind.Skip8
  table[WasmOp.PrefixMisc] = OpKind.Misc
  table[WasmOp.PrefixSimd] = OpKind.Simd
  table[WasmOp.PrefixAtomic] = OpKind.Atomic
  return table
}

function buildBlockTypeTable(): Uint8Array {
  const table = new Uint8Array(BYTE_TABLE_LENGTH)
  const types = [
    WASM_BLOCK_VOID,
    WasmValType.I32,
    WasmValType.I64,
    WasmValType.F32,
    WasmValType.F64,
    WasmValType.V128,
    WasmValType.FuncRef,
    WasmValType.ExternRef,
  ]
  for (const type of types) table[type] = FLAG_PRESENT
  return table
}

// 0xfc sub-opcode -> number of LEB immediates (memory.init carries data + memory index).
const BULK_IMMEDIATES = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 2, 1, 2, 1, 2, 1, 1, 1])

function buildBulkMutableTable(): Uint8Array {
  const table = new Uint8Array(BULK_IMMEDIATES.length)
  table[WasmMisc.DataDrop] = FLAG_PRESENT
  table[WasmMisc.TableInit] = FLAG_PRESENT
  table[WasmMisc.TableCopy] = FLAG_PRESENT
  table[WasmMisc.TableGrow] = FLAG_PRESENT
  table[WasmMisc.TableFill] = FLAG_PRESENT
  return table
}

const OPCODE_KIND = buildOpcodeTable()
const SINGLE_BYTE_BLOCK_TYPES = buildBlockTypeTable()
const BULK_MUTABLE = buildBulkMutableTable()

function readLebBounded(cursor: Cursor, end: number): number {
  const bytes = cursor.bytes
  let at = cursor.at
  if (at >= end) cursor.invalid(CodeError.Truncated)
  const first = bytes[at++]!
  if (first < LEB_CONTINUATION) {
    cursor.at = at
    return first
  }
  let result = first & LEB_PAYLOAD_MASK
  let shift = LEB_SHIFT_STEP
  for (;;) {
    if (at >= end) cursor.invalid(CodeError.Truncated)
    const value = bytes[at++]!
    if (shift < LEB_BITWISE_SHIFT_LIMIT) result |= (value & LEB_PAYLOAD_MASK) << shift
    else if (shift === LEB_BITWISE_SHIFT_LIMIT)
      result += (value & LEB_PAYLOAD_MASK) * LEB_FIFTH_BYTE_FACTOR
    if (value < LEB_CONTINUATION) {
      cursor.at = at
      return result
    }
    if (shift > LEB_MAX_SHIFT) cursor.invalid(CodeError.InvalidLeb)
    shift += LEB_SHIFT_STEP
  }
}

function skipLebTail(
  bytes: Uint8Array,
  at: number,
  end: number,
  invalid: (reason: string) => never,
): number {
  for (let shift = LEB_SHIFT_STEP; ; shift += LEB_SHIFT_STEP) {
    if (at >= end) invalid(CodeError.Truncated)
    if (bytes[at++]! < LEB_CONTINUATION) return at
    if (shift > LEB_MAX_SHIFT) invalid(CodeError.InvalidLeb)
  }
}

function skipLeb(
  bytes: Uint8Array,
  at: number,
  end: number,
  invalid: (reason: string) => never,
): number {
  if (at >= end) invalid(CodeError.Truncated)
  const first = bytes[at++]!
  if (first < LEB_CONTINUATION) return at
  return skipLebTail(bytes, at, end, invalid)
}

function skipFixed(
  at: number,
  count: number,
  end: number,
  invalid: (reason: string) => never,
): number {
  const next = at + count
  if (next > end) invalid(CodeError.Truncated)
  return next
}

/** Scan instructions of validated modules without treating immediates as opcodes. */
export class Cursor {
  at = 0
  constructor(
    readonly bytes: Uint8Array,
    readonly invalid: (reason: string) => never,
  ) {}
  byte(): number {
    const at = this.at
    if (at >= this.bytes.length) this.invalid(CodeError.Truncated)
    this.at = at + 1
    return this.bytes[at]!
  }
  expect(...values: number[]): void {
    for (const value of values) {
      if (this.byte() !== value) this.invalid(CodeError.UnexpectedInstruction)
    }
  }
  index(expected: number): void {
    if (this.leb() !== expected) this.invalid(CodeError.UnexpectedIndex)
  }
  /** Signed i32 immediate, viewed as an unsigned address or bit pattern. */
  i32(): number {
    const start = this.at
    const value = this.leb()
    const shift = (this.at - start) * LEB_SHIFT_STEP
    if (shift >= LEB_I32_BITS || !(this.bytes[this.at - 1]! & LEB_SIGN_BIT)) return value >>> 0
    return (value - (1 << shift)) >>> 0
  }
  leb(): number {
    return readLebBounded(this, this.bytes.length)
  }
  skip(count: number): void {
    if (this.at + count > this.bytes.length) this.invalid(CodeError.Truncated)
    this.at += count
  }
}

export interface CodePolicy {
  readonly start: number
  readonly template?: number
}

function skipBlockType(
  bytes: Uint8Array,
  at: number,
  end: number,
  invalid: (reason: string) => never,
): number {
  if (at >= end) invalid(CodeError.Truncated)
  if (SINGLE_BYTE_BLOCK_TYPES[bytes[at]!] === FLAG_PRESENT) return at + 1
  return skipLeb(bytes, at, end, invalid)
}

function skipMemArg(
  bytes: Uint8Array,
  at: number,
  end: number,
  invalid: (reason: string) => never,
): number {
  if (at >= end) invalid(CodeError.Truncated)
  const flagsByte = bytes[at++]!
  if (flagsByte >= MEMARG_MEMORY_INDEX_FLAG) {
    if (flagsByte >= LEB_CONTINUATION) at = skipLebTail(bytes, at, end, invalid)
    if (flagsByte & MEMARG_MEMORY_INDEX_FLAG) at = skipLeb(bytes, at, end, invalid)
  }
  return skipLeb(bytes, at, end, invalid)
}

function skipValueType(
  bytes: Uint8Array,
  at: number,
  end: number,
  invalid: (reason: string) => never,
): number {
  if (at >= end) invalid(CodeError.Truncated)
  const type = bytes[at++]!
  if (type === WasmValType.RefNull || type === WasmValType.Ref)
    return skipLeb(bytes, at, end, invalid)
  return at
}

function skipCallRef(cursor: Cursor, at: number, end: number, policy?: CodePolicy): number {
  const bytes = cursor.bytes
  if (policy === undefined) return skipLeb(bytes, at, end, cursor.invalid)
  if (at >= end) cursor.invalid(CodeError.Truncated)
  const first = bytes[at]!
  if (first < LEB_CONTINUATION) {
    if (first === policy.start) cursor.invalid(CodeError.ReenteredInitializer)
    return at + 1
  }
  cursor.at = at
  if (readLebBounded(cursor, end) === policy.start) cursor.invalid(CodeError.ReenteredInitializer)
  return cursor.at
}

function skipBrTable(cursor: Cursor, at: number, end: number): number {
  const bytes = cursor.bytes
  const invalid = cursor.invalid
  cursor.at = at
  const count = readLebBounded(cursor, end)
  let next = cursor.at
  for (let remaining = count; remaining >= 0; remaining--) next = skipLeb(bytes, next, end, invalid)
  return next
}

function skipSelectTyped(cursor: Cursor, at: number, end: number): number {
  const bytes = cursor.bytes
  const invalid = cursor.invalid
  cursor.at = at
  const count = readLebBounded(cursor, end)
  let next = cursor.at
  for (let remaining = count; remaining > 0; remaining--)
    next = skipValueType(bytes, next, end, invalid)
  return next
}

function skipTryTable(cursor: Cursor, at: number, end: number): number {
  const bytes = cursor.bytes
  const invalid = cursor.invalid
  cursor.at = skipBlockType(bytes, at, end, invalid)
  const count = readLebBounded(cursor, end)
  let next = cursor.at
  for (let remaining = count; remaining > 0; remaining--) {
    if (next >= end) invalid(CodeError.Truncated)
    const kind = bytes[next++]!
    if (kind <= WasmCatch.CatchRef) next = skipLeb(bytes, next, end, invalid)
    next = skipLeb(bytes, next, end, invalid)
  }
  return next
}

function skipBulk(cursor: Cursor, at: number, end: number, policy?: CodePolicy): number {
  const bytes = cursor.bytes
  const invalid = cursor.invalid
  cursor.at = at
  const sub = readLebBounded(cursor, end)
  if (policy && sub === WasmMisc.MemoryInit) {
    if (readLebBounded(cursor, end) !== policy.template)
      return invalid(CodeError.UnexpectedMemoryInit)
    return skipLeb(bytes, cursor.at, end, invalid)
  }
  if (policy && BULK_MUTABLE[sub] === FLAG_PRESENT) return invalid(CodeError.MutableSegmentOrTable)
  const count = BULK_IMMEDIATES[sub]
  if (count === undefined) return invalid(`unsupported opcode 0xfc:${sub}`)
  let next = cursor.at
  for (let index = 0; index < count; index++) next = skipLeb(bytes, next, end, invalid)
  return next
}

function skipSimd(cursor: Cursor, at: number, end: number): number {
  const bytes = cursor.bytes
  const invalid = cursor.invalid
  cursor.at = at
  const sub = readLebBounded(cursor, end)
  const next = cursor.at
  if (sub <= WasmSimd.MemoryLast || sub === WasmSimd.LoadZero32 || sub === WasmSimd.LoadZero64)
    return skipMemArg(bytes, next, end, invalid)
  if (sub === WasmSimd.V128Const || sub === WasmSimd.Shuffle)
    return skipFixed(next, WASM_V128_BYTES, end, invalid)
  if (sub >= WasmSimd.LaneFirst && sub <= WasmSimd.LaneLast) return skipFixed(next, 1, end, invalid)
  if (sub >= WasmSimd.LoadLaneFirst && sub <= WasmSimd.LoadLaneLast)
    return skipFixed(skipMemArg(bytes, next, end, invalid), 1, end, invalid)
  if (sub > WasmSimd.Last) invalid(`unsupported opcode 0xfd:${sub}`)
  return next
}

function skipAtomic(cursor: Cursor, at: number, end: number, policy?: CodePolicy): number {
  const bytes = cursor.bytes
  const invalid = cursor.invalid
  cursor.at = at
  const sub = readLebBounded(cursor, end)
  if (policy && (sub === WasmAtomic.Wait32 || sub === WasmAtomic.Wait64))
    return invalid(CodeError.UnsupervisedWait)
  const next = cursor.at
  if (sub === WasmAtomic.Fence) return skipFixed(next, 1, end, invalid)
  if (sub <= WasmAtomic.Wait64 || (sub >= WasmAtomic.LoadFirst && sub <= WasmAtomic.RmwLast))
    return skipMemArg(bytes, next, end, invalid)
  return invalid(`unsupported opcode 0xfe:${sub}`)
}

function stepOther(
  cursor: Cursor,
  kind: number,
  opcode: number,
  at: number,
  end: number,
  policy: CodePolicy | undefined,
  stopOnGrow: boolean,
): number {
  const bytes = cursor.bytes
  const invalid = cursor.invalid
  switch (kind) {
    case OpKind.Block:
      return skipBlockType(bytes, at, end, invalid)
    case OpKind.CallRef:
      return skipCallRef(cursor, at, end, policy)
    case OpKind.Skip4:
      return skipFixed(at, WASM_F32_BYTES, end, invalid)
    case OpKind.Skip8:
      return skipFixed(at, WASM_F64_BYTES, end, invalid)
    case OpKind.Leb2:
      return skipLeb(bytes, skipLeb(bytes, at, end, invalid), end, invalid)
    case OpKind.TableSet:
      if (policy !== undefined) invalid(CodeError.MutableTable)
      return skipLeb(bytes, at, end, invalid)
    case OpKind.MemoryGrow: {
      const next = skipLeb(bytes, at, end, invalid)
      if (!stopOnGrow) return next
      cursor.at = next
      return GROW_SENTINEL
    }
    case OpKind.BrTable:
      return skipBrTable(cursor, at, end)
    case OpKind.SelectTyped:
      return skipSelectTyped(cursor, at, end)
    case OpKind.TryTable:
      return skipTryTable(cursor, at, end)
    case OpKind.Misc:
      return skipBulk(cursor, at, end, policy)
    case OpKind.Simd:
      return skipSimd(cursor, at, end)
    case OpKind.Atomic:
      return skipAtomic(cursor, at, end, policy)
    default:
      return invalid(`unsupported opcode 0x${opcode.toString(16)}`)
  }
}

function skipLocalsBounded(cursor: Cursor, end: number): void {
  const bytes = cursor.bytes
  const invalid = cursor.invalid
  const groups = readLebBounded(cursor, end)
  let at = cursor.at
  for (let remaining = groups; remaining > 0; remaining--) {
    at = skipLeb(bytes, at, end, invalid)
    at = skipValueType(bytes, at, end, invalid)
  }
  cursor.at = at
}

/** Returns false at the first memory.grow; throws on an undecodable instruction. */
export function instruction(cursor: Cursor, policy?: CodePolicy): boolean {
  const bytes = cursor.bytes
  const end = bytes.length
  const at = cursor.at
  if (at >= end) cursor.invalid(CodeError.Truncated)
  const opcode = bytes[at]!
  const kind = OPCODE_KIND[opcode]!
  if (kind === OpKind.None) {
    cursor.at = at + 1
    return true
  }
  if (kind === OpKind.Leb1) {
    cursor.at = skipLeb(bytes, at + 1, end, cursor.invalid)
    return true
  }
  if (kind === OpKind.MemArg) {
    cursor.at = skipMemArg(bytes, at + 1, end, cursor.invalid)
    return true
  }
  const next = stepOther(cursor, kind, opcode, at + 1, end, policy, true)
  if (next < 0) return false
  cursor.at = next
  return true
}

/** Scans a function body's locals and every instruction up to `end`, optionally enforcing `policy`. */
export function scanFunctionBody(cursor: Cursor, end: number, policy?: CodePolicy): void {
  const bytes = cursor.bytes
  const invalid = cursor.invalid
  if (end < cursor.at || end > bytes.length) invalid(CodeError.Truncated)
  skipLocalsBounded(cursor, end)
  let at = cursor.at
  while (at < end) {
    const opcode = bytes[at++]!
    const kind = OPCODE_KIND[opcode]!
    if (kind === OpKind.None) continue
    if (kind === OpKind.Leb1) {
      at = skipLeb(bytes, at, end, invalid)
      continue
    }
    if (kind === OpKind.MemArg) {
      at = skipMemArg(bytes, at, end, invalid)
      continue
    }
    at = stepOther(cursor, kind, opcode, at, end, policy, false)
  }
  cursor.at = at
}

export function skipLocals(code: Cursor): void {
  skipLocalsBounded(code, code.bytes.length)
}
