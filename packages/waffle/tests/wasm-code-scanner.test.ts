import { describe, expect, test } from "bun:test"
import {
  Cursor,
  instruction,
  scanFunctionBody,
  skipLocals,
  type CodePolicy,
} from "../memory/code.js"
import {
  WASM_BLOCK_VOID,
  WASM_F32_BYTES,
  WASM_F64_BYTES,
  WASM_V128_BYTES,
  WasmAtomic,
  WasmCatch,
  WasmMisc,
  WasmOp,
  WasmSimd,
  WasmValType,
} from "../memory/wasm-format.js"
import { i32Const, uleb } from "./fixtures/n1-wasm-programs.js"

function repeat(count: number, value: number): number[] {
  return Array.from({ length: count }, () => value)
}

const TWO_POW_32_LEB = [0x80, 0x80, 0x80, 0x80, 0x10]
const OVERLONG_LEB_11_CONT = repeat(11, 0x80)
const TEN_CONT_PLUS_ZERO = repeat(10, 0x80).concat(0x00)
const TEN_CONT_TRUNCATED = repeat(10, 0x80)
const TRAILING_SENTINEL = [0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01]

const ExtraOp = {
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
} as const

class ScanError extends Error {}

function fail(reason: string): never {
  throw new ScanError(reason)
}

function makeCursor(bytes: readonly number[]): Cursor {
  return new Cursor(new Uint8Array(bytes), fail)
}

function scanAllViaInstruction(bytes: readonly number[], policy?: CodePolicy): number {
  const cursor = makeCursor(bytes)
  let grows = 0
  while (cursor.at < cursor.bytes.length) {
    if (!instruction(cursor, policy)) grows++
  }
  expect(cursor.at).toBe(cursor.bytes.length)
  return grows
}

function scanAllViaBody(bytes: readonly number[], policy?: CodePolicy): void {
  const full = [0].concat(bytes, TRAILING_SENTINEL)
  const cursor = makeCursor(full)
  const end = 1 + bytes.length
  scanFunctionBody(cursor, end, policy)
  expect(cursor.at).toBe(end)
}

function expectBothFail(bytes: readonly number[], expected: string, policy?: CodePolicy): void {
  expect(() => scanAllViaInstruction(bytes, policy)).toThrow(expected)
  expect(() => scanAllViaBody(bytes, policy)).toThrow(expected)
}

describe("Cursor primitives and LEB128 decoding", () => {
  test("decodes 1- to 5-byte unsigned LEB128 values without 32-bit truncation", () => {
    const cases: readonly (readonly [readonly number[], number])[] = [
      [[0x00], 0],
      [[0x7f], 127],
      [uleb(128), 128],
      [uleb(16_383), 16_383],
      [uleb(16_384), 16_384],
      [uleb(2_097_151), 2_097_151],
      [uleb(268_435_455), 268_435_455],
      [uleb(268_435_456), 268_435_456],
      [uleb(0x7fff_ffff), 0x7fff_ffff],
      [uleb(0x8000_0000), 0x8000_0000],
      [uleb(0xffff_ffff), 0xffff_ffff],
      [TWO_POW_32_LEB, 4_294_967_296],
      [[0xff, 0xff, 0xff, 0xff, 0x7f], 34_359_738_367],
    ]
    for (const [encoded, expected] of cases) {
      const cursor = makeCursor(encoded)
      expect(cursor.leb()).toBe(expected)
      expect(cursor.at).toBe(encoded.length)
    }
  })

  test("decodes 6- to 10-byte i64 LEB128 and preserves 11-byte termination vs overflow parity", () => {
    const i64Max = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00]
    const cMax = makeCursor(i64Max)
    expect(cMax.leb()).toBe(34_359_738_367)
    expect(cMax.at).toBe(10)

    const c11Term = makeCursor(TEN_CONT_PLUS_ZERO)
    expect(c11Term.leb()).toBe(0)
    expect(c11Term.at).toBe(11)

    expect(() => makeCursor(TEN_CONT_TRUNCATED).leb()).toThrow("truncated code section")
    expect(() => makeCursor(OVERLONG_LEB_11_CONT).leb()).toThrow("invalid LEB128 in code section")
  })

  test("decodes signed i32 immediates across all 1- to 5-byte boundaries", () => {
    const values = [
      0, 1, 63, -1, -64, -65, 64, 127, -128, 8_191, -8_192, 1_048_575, -1_048_576, 134_217_727,
      -134_217_728, 0x7fff_ffff, -0x8000_0000,
    ]
    for (const value of values) {
      const encoded = i32Const(value).slice(1)
      const cursor = makeCursor(encoded)
      expect(cursor.i32()).toBe(value >>> 0)
      expect(cursor.at).toBe(encoded.length)
    }
  })

  test("enforces exact byte, expect, index, and skip errors", () => {
    expect(() => makeCursor([]).byte()).toThrow("truncated code section")
    expect(() => makeCursor([0x01]).expect(0x01, 0x02)).toThrow("truncated code section")
    expect(() => makeCursor([0x01, 0x03]).expect(0x01, 0x02)).toThrow("unexpected instruction")
    expect(() => makeCursor([0x05]).index(4)).toThrow("unexpected index")
    expect(() => makeCursor([0x01, 0x02]).skip(3)).toThrow("truncated code section")
  })
})

describe("valid bytecode coverage across every opcode family", () => {
  test("scans control, exception, parametric, variable, table, memory, numeric, and reference ops", () => {
    const blockTypes: readonly (readonly number[])[] = [
      [WASM_BLOCK_VOID],
      [WasmValType.I32],
      [WasmValType.I64],
      [WasmValType.F32],
      [WasmValType.F64],
      [WasmValType.V128],
      [WasmValType.FuncRef],
      [WasmValType.ExternRef],
      [WasmValType.ExnRef],
      uleb(300),
    ]
    const stream: number[] = []
    for (const bt of blockTypes) {
      stream.push(WasmOp.Block, ...bt, WasmOp.Loop, ...bt, WasmOp.If, ...bt, WasmOp.Else)
      stream.push(WasmOp.LegacyTry, ...bt, ExtraOp.LegacyCatch, 0, ExtraOp.LegacyCatchAll)
      stream.push(WasmOp.End, WasmOp.End, WasmOp.End, WasmOp.End)
    }

    const noImm = [
      WasmOp.Unreachable,
      WasmOp.Nop,
      WasmOp.ThrowRef,
      WasmOp.Return,
      WasmOp.Drop,
      WasmOp.Select,
      WasmOp.RefIsNull,
      ExtraOp.RefEq,
      ExtraOp.RefAsNonNull,
    ]
    stream.push(...noImm)

    for (let op = WasmOp.NumericFirst; op <= WasmOp.NumericLast; op++) stream.push(op)

    const oneLeb = [
      WasmOp.Throw,
      ExtraOp.LegacyRethrow,
      WasmOp.Br,
      WasmOp.BrIf,
      WasmOp.Call,
      WasmOp.ReturnCall,
      ExtraOp.CallRef,
      ExtraOp.ReturnCallRef,
      ExtraOp.LegacyDelegate,
      WasmOp.LocalGet,
      WasmOp.LocalSet,
      WasmOp.LocalTee,
      WasmOp.GlobalGet,
      WasmOp.GlobalSet,
      WasmOp.TableGet,
      WasmOp.TableSet,
      WasmOp.MemorySize,
      WasmOp.I32Const,
      WasmOp.I64Const,
      WasmOp.RefNull,
      WasmOp.RefFunc,
      ExtraOp.BrOnNull,
      ExtraOp.BrOnNonNull,
    ]
    for (const op of oneLeb) stream.push(op, ...uleb(130))

    stream.push(WasmOp.CallIndirect, ...uleb(200), ...uleb(1))
    stream.push(WasmOp.ReturnCallIndirect, 0, 0)

    // Load/store across all memarg flag shapes: simple, multi-memory, multi-byte w/ and w/o 0x40.
    for (let op = WasmOp.LoadFirst; op <= WasmOp.StoreLast; op++) {
      stream.push(op, 0x02, ...uleb(16))
      stream.push(op, 0x42, ...uleb(3), ...uleb(1024))
      stream.push(op, 0x82, 0x01, ...uleb(64))
      stream.push(op, 0xc2, 0x01, ...uleb(2), ...uleb(128))
    }

    // br_table with 0 targets and 3 targets.
    stream.push(WasmOp.BrTable, 0, 0)
    stream.push(WasmOp.BrTable, 3, ...uleb(1), ...uleb(2), ...uleb(3), ...uleb(4))

    // Typed select with plain value types and typed references.
    stream.push(
      WasmOp.SelectTyped,
      3,
      WasmValType.I32,
      WasmValType.RefNull,
      ...uleb(7),
      WasmValType.Ref,
      ...uleb(9),
    )

    // try_table with all 4 catch clause kinds.
    stream.push(
      WasmOp.TryTable,
      WASM_BLOCK_VOID,
      4,
      WasmCatch.Catch,
      ...uleb(1),
      ...uleb(0),
      WasmCatch.CatchRef,
      ...uleb(2),
      ...uleb(1),
      WasmCatch.CatchAll,
      ...uleb(2),
      WasmCatch.CatchAllRef,
      ...uleb(3),
    )

    // Floating-point constants containing misleading 0x40 / 0xff bytes.
    stream.push(WasmOp.F32Const, ...repeat(WASM_F32_BYTES, WasmOp.MemoryGrow))
    stream.push(WasmOp.F64Const, ...repeat(WASM_F64_BYTES, 0xff))

    expect(scanAllViaInstruction(stream)).toBe(0)
    scanAllViaBody(stream)
  })

  test("scans all 0xfc misc, 0xfd SIMD, and 0xfe atomic opcodes", () => {
    const stream: number[] = []
    // 0xfc:0..17
    for (let sub = 0; sub <= WasmMisc.TruncSatLast; sub++) stream.push(WasmOp.PrefixMisc, sub)
    stream.push(WasmOp.PrefixMisc, WasmMisc.MemoryInit, ...uleb(2), ...uleb(0))
    stream.push(WasmOp.PrefixMisc, WasmMisc.DataDrop, ...uleb(1))
    stream.push(WasmOp.PrefixMisc, WasmMisc.MemoryCopy, 0, 0)
    stream.push(WasmOp.PrefixMisc, WasmMisc.MemoryFill, 0)
    stream.push(WasmOp.PrefixMisc, WasmMisc.TableInit, 0, 0)
    stream.push(WasmOp.PrefixMisc, WasmMisc.ElemDrop, 0)
    stream.push(WasmOp.PrefixMisc, WasmMisc.TableCopy, 0, 1)
    stream.push(WasmOp.PrefixMisc, WasmMisc.TableGrow, 0)
    stream.push(WasmOp.PrefixMisc, WasmMisc.TableSize, 0)
    stream.push(WasmOp.PrefixMisc, WasmMisc.TableFill, 0)

    // 0xfd SIMD: memory ops, v128.const, shuffle, lanes, load/store lanes, no-imm up to Last.
    for (const sub of [0x00, WasmSimd.MemoryLast, WasmSimd.LoadZero32, WasmSimd.LoadZero64]) {
      stream.push(WasmOp.PrefixSimd, ...uleb(sub), 0x43, 1, ...uleb(24))
    }
    for (const sub of [WasmSimd.V128Const, WasmSimd.Shuffle]) {
      stream.push(WasmOp.PrefixSimd, ...uleb(sub), ...repeat(WASM_V128_BYTES, WasmOp.MemoryGrow))
    }
    for (let sub = WasmSimd.LaneFirst; sub <= WasmSimd.LaneLast; sub++) {
      stream.push(WasmOp.PrefixSimd, ...uleb(sub), 0)
    }
    for (let sub = WasmSimd.LoadLaneFirst; sub <= WasmSimd.LoadLaneLast; sub++) {
      stream.push(WasmOp.PrefixSimd, ...uleb(sub), 0x02, ...uleb(8), 3)
    }
    for (const sub of [0x0e, 0x23, WasmSimd.Bitselect, 0x5e, 0x100, WasmSimd.Last]) {
      stream.push(WasmOp.PrefixSimd, ...uleb(sub))
    }

    // 0xfe atomic: notify, wait32, wait64, fence, loads/stores/RMW/cmpxchg.
    for (const sub of [
      WasmAtomic.Notify,
      WasmAtomic.Wait32,
      WasmAtomic.Wait64,
      WasmAtomic.LoadFirst,
      WasmAtomic.StoreFirst,
      WasmAtomic.RmwFirst,
      WasmAtomic.CmpxchgFirst,
      WasmAtomic.RmwLast,
    ]) {
      stream.push(WasmOp.PrefixAtomic, ...uleb(sub), 0x02, ...uleb(4))
    }
    stream.push(WasmOp.PrefixAtomic, WasmAtomic.Fence, 0x00)

    expect(scanAllViaInstruction(stream)).toBe(0)
    scanAllViaBody(stream)
  })

  test("memory.grow returns false from instruction() and continues in scanFunctionBody()", () => {
    const seq = [WasmOp.MemoryGrow, ...uleb(0), WasmOp.Nop]
    const cursor = makeCursor(seq)
    expect(instruction(cursor)).toBe(false)
    expect(cursor.at).toBe(2)
    expect(instruction(cursor)).toBe(true)
    expect(cursor.at).toBe(3)

    // scanFunctionBody must NOT stop at memory.grow and must still enforce policy after it.
    const policy: CodePolicy = { start: 7, template: 2 }
    expect(() => scanAllViaBody([WasmOp.MemoryGrow, 0, WasmOp.Call, ...uleb(7)], policy)).toThrow(
      "re-entered initializer",
    )
  })

  test("skipLocals handles zero, plain, and typed-reference local groups", () => {
    const empty = makeCursor([0, WasmOp.End])
    skipLocals(empty)
    expect(empty.at).toBe(1)

    const typed = makeCursor([
      3,
      2,
      WasmValType.I32,
      1,
      WasmValType.RefNull,
      ...uleb(150),
      4,
      WasmValType.Ref,
      ...uleb(3),
      WasmOp.End,
    ])
    skipLocals(typed)
    expect(typed.at).toBe(typed.bytes.length - 1)
  })
})

describe("policy-rejection parity", () => {
  const policy: CodePolicy = { start: 200, template: 3 }

  test("allows permitted instructions under policy", () => {
    const allowed = [
      WasmOp.Call,
      ...uleb(199),
      WasmOp.ReturnCall,
      ...uleb(201),
      WasmOp.RefFunc,
      ...uleb(0),
      WasmOp.PrefixMisc,
      WasmMisc.MemoryInit,
      ...uleb(3),
      0,
      WasmOp.PrefixMisc,
      WasmMisc.MemoryCopy,
      0,
      0,
      WasmOp.PrefixMisc,
      WasmMisc.MemoryFill,
      0,
      WasmOp.PrefixMisc,
      WasmMisc.ElemDrop,
      0,
      WasmOp.PrefixMisc,
      WasmMisc.TableSize,
      0,
      WasmOp.PrefixAtomic,
      WasmAtomic.Notify,
      2,
      0,
      WasmOp.PrefixAtomic,
      WasmAtomic.Fence,
      0,
      WasmOp.PrefixAtomic,
      WasmAtomic.RmwFirst,
      2,
      0,
    ]
    expect(scanAllViaInstruction(allowed, policy)).toBe(0)
    scanAllViaBody(allowed, policy)
  })

  test("rejects table.set immediately under policy even at EOF", () => {
    expectBothFail([WasmOp.TableSet, 0], "mutable table", policy)
    expectBothFail([WasmOp.TableSet], "mutable table", policy)
  })

  test("rejects call, return_call, and ref.func targeting start (single- and multi-byte LEB)", () => {
    for (const start of [5, 200]) {
      const p: CodePolicy = { start, template: 3 }
      for (const op of [WasmOp.Call, WasmOp.ReturnCall, WasmOp.RefFunc]) {
        expectBothFail([op, ...uleb(start)], "re-entered initializer", p)
      }
    }
  })

  test("rejects memory.init when template mismatches or is absent", () => {
    expectBothFail(
      [WasmOp.PrefixMisc, WasmMisc.MemoryInit, ...uleb(4), 0],
      "unexpected memory.init",
      policy,
    )
    expectBothFail(
      [WasmOp.PrefixMisc, WasmMisc.MemoryInit, ...uleb(3), 0],
      "unexpected memory.init",
      { start: 200 },
    )
    // Truncated right after sub-opcode still reports truncation before template compare.
    expectBothFail([WasmOp.PrefixMisc, WasmMisc.MemoryInit], "truncated code section", policy)
    // Truncated right after matching template index reports truncation on memory index.
    expectBothFail(
      [WasmOp.PrefixMisc, WasmMisc.MemoryInit, ...uleb(3)],
      "truncated code section",
      policy,
    )
  })

  test("rejects mutable segment and table 0xfc sub-opcodes immediately under policy", () => {
    const disallowed = [
      WasmMisc.DataDrop,
      WasmMisc.TableInit,
      WasmMisc.TableCopy,
      WasmMisc.TableGrow,
      WasmMisc.TableFill,
    ]
    for (const sub of disallowed) {
      expectBothFail([WasmOp.PrefixMisc, sub], "mutable segment or table", policy)
      expectBothFail([WasmOp.PrefixMisc, sub, 0, 0], "mutable segment or table", policy)
    }
  })

  test("rejects atomic wait32 and wait64 immediately under policy", () => {
    for (const sub of [WasmAtomic.Wait32, WasmAtomic.Wait64]) {
      expectBothFail([WasmOp.PrefixAtomic, sub], "unsupervised wait", policy)
      expectBothFail([WasmOp.PrefixAtomic, sub, 2, 0], "unsupervised wait", policy)
    }
  })
})

describe("malformed bytecode, unsupported opcodes, and boundary rejections", () => {
  test("rejects every unsupported single-byte opcode with exact hex message", () => {
    const invalidOpcodes: number[] = [0x16, 0x17, 0x1d, 0x1e, 0x27, 0xff]
    for (let op = 0xc5; op <= 0xcf; op++) invalidOpcodes.push(op)
    for (let op = 0xd7; op <= 0xfb; op++) invalidOpcodes.push(op)
    for (const op of invalidOpcodes) {
      expectBothFail([op], `unsupported opcode 0x${op.toString(16)}`)
    }
  })

  test("rejects unsupported 0xfc, 0xfd, and 0xfe sub-opcodes including 2^32 non-wrapping LEBs", () => {
    expectBothFail([WasmOp.PrefixMisc, 18], "unsupported opcode 0xfc:18")
    expectBothFail([WasmOp.PrefixMisc, ...TWO_POW_32_LEB], "unsupported opcode 0xfc:4294967296")

    expectBothFail([WasmOp.PrefixSimd, ...uleb(WasmSimd.Last + 1)], "unsupported opcode 0xfd:276")
    expectBothFail([WasmOp.PrefixSimd, ...TWO_POW_32_LEB], "unsupported opcode 0xfd:4294967296")

    for (let sub = 0x04; sub <= 0x0f; sub++) {
      expectBothFail([WasmOp.PrefixAtomic, sub], `unsupported opcode 0xfe:${sub}`)
    }
    expectBothFail([WasmOp.PrefixAtomic, WasmAtomic.RmwLast + 1], "unsupported opcode 0xfe:79")
    expectBothFail([WasmOp.PrefixAtomic, ...TWO_POW_32_LEB], "unsupported opcode 0xfe:4294967296")
  })

  test("rejects truncated immediates at exact body boundaries even with trailing buffer bytes", () => {
    const truncatedCases: readonly (readonly number[])[] = [
      [WasmOp.LocalGet],
      [WasmOp.LocalGet, 0x80],
      [WasmOp.Block],
      [WasmOp.Block, 0x80],
      [WasmOp.LoadFirst],
      [WasmOp.LoadFirst, 0x02],
      [WasmOp.LoadFirst, 0x42],
      [WasmOp.LoadFirst, 0x42, 0x00],
      [WasmOp.LoadFirst, 0x82],
      [WasmOp.CallIndirect, 0x00],
      [WasmOp.TableSet],
      [WasmOp.MemoryGrow],
      [WasmOp.F32Const, 0, 0, 0],
      [WasmOp.F64Const, 0, 0, 0, 0, 0, 0, 0],
      [WasmOp.BrTable],
      [WasmOp.BrTable, 1, 0],
      [WasmOp.SelectTyped, 1],
      [WasmOp.SelectTyped, 1, WasmValType.RefNull],
      [WasmOp.TryTable, WASM_BLOCK_VOID, 1, WasmCatch.Catch, 0],
      [WasmOp.TryTable, WASM_BLOCK_VOID, 1, WasmCatch.CatchAll],
      [WasmOp.PrefixMisc],
      [WasmOp.PrefixMisc, WasmMisc.MemoryCopy, 0],
      [WasmOp.PrefixSimd],
      [WasmOp.PrefixSimd, WasmSimd.V128Const, ...repeat(15, 0)],
      [WasmOp.PrefixSimd, WasmSimd.LaneFirst],
      [WasmOp.PrefixSimd, WasmSimd.LoadLaneFirst, 0x02, 0x00],
      [WasmOp.PrefixAtomic],
      [WasmOp.PrefixAtomic, WasmAtomic.Fence],
      [WasmOp.PrefixAtomic, WasmAtomic.Notify, 0x02],
    ]
    for (const seq of truncatedCases) {
      expectBothFail(seq, "truncated code section")
    }
    // Truncated locals inside a larger buffer must also fail at body end.
    const cursor = makeCursor([1, 2, WasmValType.RefNull].concat(TRAILING_SENTINEL))
    expect(() => scanFunctionBody(cursor, 3)).toThrow("truncated code section")
    expect(() => scanFunctionBody(cursor, cursor.bytes.length + 1)).toThrow(
      "truncated code section",
    )
  })

  test("rejects overlong LEB128 immediates across opcode kinds", () => {
    const overlongCases: readonly (readonly number[])[] = [
      [WasmOp.I32Const, ...OVERLONG_LEB_11_CONT],
      [WasmOp.LoadFirst, ...OVERLONG_LEB_11_CONT],
      [WasmOp.LoadFirst, 0x02, ...OVERLONG_LEB_11_CONT],
      [WasmOp.Call, ...OVERLONG_LEB_11_CONT],
      [WasmOp.PrefixMisc, ...OVERLONG_LEB_11_CONT],
      [WasmOp.PrefixSimd, ...OVERLONG_LEB_11_CONT],
      [WasmOp.PrefixAtomic, ...OVERLONG_LEB_11_CONT],
    ]
    for (const seq of overlongCases) {
      expectBothFail(seq, "invalid LEB128 in code section")
    }
    expectBothFail([WasmOp.Call, ...OVERLONG_LEB_11_CONT], "invalid LEB128 in code section", {
      start: 0,
    })
  })
})
