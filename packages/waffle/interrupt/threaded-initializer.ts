import type { InitializerGuard, inspectStaticCommand } from "../memory/declarations.js"
import {
  Cursor,
  instruction,
  scanFunctionBody,
  skipLocals,
  type CodePolicy,
} from "../memory/code.js"
import { decodeWasmLimits } from "../memory/limits.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import {
  WASM_BLOCK_VOID,
  WASM_FATAL_IMPORT,
  WASM_WAIT32_ALIGN_LOG2,
  WasmAtomic,
  WasmDataSegment,
  WasmElemSegment,
  WasmImportModule,
  WasmMisc,
  WasmMutability,
  WasmOp as Op,
  WasmSection,
  WasmValType,
  WasmWaitImport,
  WasiThreads,
} from "../memory/wasm-format.js"
import { ExecutableFormatError } from "../proc/start-errno.js"
import { ContinuationAbi } from "./continuation-abi.js"
import { Helper } from "./bulk.js"
import { INTERRUPT_INTERVAL } from "./rewriter-internal.js"

type Command = NonNullable<ReturnType<typeof inspectStaticCommand>>
function invalid(reason: string): never {
  throw new ExecutableFormatError(`threaded continuation: ${reason}`)
}
const Guard = Object.freeze({ Empty: 0, Copying: 1, Complete: 2 } as const)
const WordBytes = 4
const WakeAll = 0xffff_ffff
const WaitWrappers = 2
const TableInitializer = 0x40
const TableHasMaximum = 1
// PassGlobals::after appends mode, top, chunk, limit, started and arena before the ABI revision.
const PassMutableGlobals = 6
const InfiniteTimeout = 0x7f // Canonical signed LEB for i64.const -1

function check(condition: boolean): asserts condition {
  if (!condition) throw new ExecutableFormatError("invalid threaded continuation initializer")
}

function section(command: Command, id: number): Cursor {
  return new Cursor(command.sections.get(id) ?? new Uint8Array([0]), invalid)
}

function dataLengths(command: Command): number[] {
  const data = section(command, WasmSection.Data)
  const lengths: number[] = []
  for (let count = data.leb(); count > 0; count--) {
    data.index(WasmDataSegment.Passive)
    const length = data.leb()
    data.skip(length)
    lengths.push(length)
  }
  check(data.at === data.bytes.length)
  return lengths
}

function expression(reader: Cursor, start: number) {
  const policy = { start }
  while (reader.bytes[reader.at] !== Op.End) instruction(reader, policy)
  reader.skip(1)
}

/** Start must be unreachable through indirect calls too. Table mutation and
 * imported tables are refused, so only initializer entries can be called. */
function checkTables(command: Command, start: number) {
  const tables = section(command, WasmSection.Table)
  for (let count = tables.leb(); count > 0; count--) {
    const initialized = tables.bytes[tables.at] === TableInitializer
    if (initialized) tables.expect(TableInitializer, 0)
    tables.expect(WasmValType.FuncRef)
    decodeWasmLimits(
      () => tables.leb(),
      (flags) => check(flags <= TableHasMaximum),
    )
    if (initialized) expression(tables, start)
  }
  check(tables.at === tables.bytes.length)
}

// Ref and RefNull carry an additional heap type, outside the continuation profile.
function singleByteType(reader: Cursor): number {
  const type = reader.byte()
  if (type === WasmValType.Ref || type === WasmValType.RefNull)
    invalid("unsupported typed reference")
  return type
}

function checkElements(command: Command, start: number) {
  const elements = section(command, WasmSection.Element)
  for (let count = elements.leb(); count > 0; count--) {
    const flags = elements.leb()
    check(flags <= WasmElemSegment.DeclarativeExprs)
    const explicit =
      flags === WasmElemSegment.ActiveTableFuncs || flags === WasmElemSegment.ActiveTableExprs
    const implicit = flags === WasmElemSegment.ActiveFuncs || flags === WasmElemSegment.ActiveExprs
    if (explicit) elements.leb()
    if (implicit || explicit) expression(elements, start)
    if (!implicit) singleByteType(elements)
    for (let entries = elements.leb(); entries > 0; entries--) {
      if (flags >= WasmElemSegment.ActiveExprs) expression(elements, start)
      else check(elements.leb() !== start)
    }
  }
  check(elements.at === elements.bytes.length)
}

function globalFacts(command: Command, start: number) {
  const globals = section(command, WasmSection.Global)
  const count = globals.leb()
  const countdown = count - 1
  const revision = command.global(ContinuationAbi.exports.abi_global)?.index
  check(revision !== undefined && revision === countdown - 1 && revision >= PassMutableGlobals)
  const guestGlobals = revision - PassMutableGlobals
  const mutableI32 = new Set<number>()
  const constants = new Map<number, number>()
  for (let index = 0; index < count; index++) {
    const type = singleByteType(globals)
    const mutable = globals.byte() === WasmMutability.Var
    const guestI32 = index < guestGlobals && type === WasmValType.I32
    if (guestI32 && mutable) mutableI32.add(index)
    if (guestI32 && !mutable && globals.bytes[globals.at] === Op.I32Const) {
      globals.skip(1)
      const value = globals.i32()
      if (globals.bytes[globals.at] === Op.End) constants.set(index, value)
    }
    if (index === countdown) {
      check(type === WasmValType.I32 && mutable)
      globals.expect(Op.I32Const)
      check(globals.i32() === INTERRUPT_INTERVAL && globals.bytes[globals.at] === Op.End)
    }
    expression(globals, start)
  }
  check(globals.at === globals.bytes.length)
  return { constants, countdown, mutableI32 }
}

function fatalGate(body: Cursor, fatal: number): void {
  body.expect(Op.Call)
  body.index(fatal)
  body.expect(Op.If, WASM_BLOCK_VOID, Op.Unreachable, Op.End)
}

/** The check of a function that has one at its entry. Only a check can name the countdown. */
function checkpoint(body: Cursor, fatal: number, countdown: number): void {
  if (body.bytes[body.at] !== Op.GlobalGet) return
  const named = new Cursor(body.bytes.subarray(body.at + 1), body.invalid)
  if (named.leb() !== countdown) return
  body.expect(Op.GlobalGet)
  body.index(countdown)
  body.expect(Op.I32Const, 1, Op.I32Sub, Op.GlobalSet)
  body.index(countdown)
  body.expect(Op.GlobalGet)
  body.index(countdown)
  body.expect(Op.I32Eqz, Op.If, WASM_BLOCK_VOID, Op.I32Const)
  check(body.i32() === INTERRUPT_INTERVAL)
  body.expect(Op.GlobalSet)
  body.index(countdown)
  fatalGate(body, fatal)
  body.expect(Op.End)
}

/** The only call on the copying-in-progress path must be a supervised wait. */
function waitWrapper(body: Cursor, host: number): void {
  body.expect(1, 1, WasmValType.I32)
  const parameters = 4
  for (let i = 0; i < parameters; i++) body.expect(Op.LocalGet, i)
  body.expect(Op.Call)
  body.index(host)
  body.expect(
    Op.LocalTee,
    parameters,
    Op.I32Const,
    0,
    Op.I32LtS,
    Op.If,
    WASM_BLOCK_VOID,
    Op.Unreachable,
    Op.End,
    Op.LocalGet,
    parameters,
    Op.End,
  )
  check(body.at === body.bytes.length)
}

function adapter(body: Cursor, command: Command, fatal: number, countdown: number): void {
  skipLocals(body)
  checkpoint(body, fatal, countdown)
  body.expect(Op.LocalGet, 0, Op.Call)
  body.index(command.definitions.get(ContinuationAbi.exports.rewind)!)
  body.expect(Op.LocalGet, 1, Op.LocalGet, 2, Op.Call)
  body.index(command.definitions.get(WasiThreads.Start)!)
  body.expect(Op.End)
  check(body.at === body.bytes.length)
}

function operand(stack: number[]): number {
  const value = stack.pop()
  check(value !== undefined)
  return value
}

/** LLVM can push a destination before setting the TLS base. Consume constants
 * in stack order so both linked and optimized forms describe the same writes. */
function operands(body: Cursor, constants: Map<number, number>, stack: number[]) {
  for (;;) {
    const op = body.byte()
    if (op === Op.I32Const) stack.push(body.i32())
    else if (op === Op.GlobalGet) {
      const value = constants.get(body.leb())
      check(value !== undefined)
      stack.push(value)
    } else if (op === Op.I32Add) stack.push((operand(stack) + operand(stack)) >>> 0)
    else return op
  }
}

function atomic(body: Cursor, sub: number, stack: number[], value: number) {
  body.index(sub)
  body.index(WASM_WAIT32_ALIGN_LOG2)
  const offset = body.leb()
  check(operand(stack) === value)
  if (sub === WasmAtomic.CmpxchgFirst) check(operand(stack) === Guard.Empty)
  const address = operand(stack) + offset
  check(!stack.length)
  return address
}

interface Layout {
  /** The index of the first function that counts what an instruction moves. */
  readonly helpers: number
  readonly mutableI32: ReadonlySet<number>
  lengths: number[]
  copied: Set<number>
  ranges: { start: number; end: number }[]
  template?: number
  tls?: number
}

/** A fill or an init. A long fill is a call of its helper, and a call before a long init counts it. */
function write(body: Cursor, op: number, stack: number[], layout: Layout): void {
  const helper = op === Op.Call ? body.leb() - layout.helpers : undefined
  if (helper === Helper.Count) body.expect(Op.PrefixMisc)
  else check(helper === undefined || helper === Helper.Fill)
  const sub = helper === Helper.Fill ? WasmMisc.MemoryFill : body.leb()
  check(helper !== Helper.Count || sub === WasmMisc.MemoryInit)
  const length = operand(stack)
  check(operand(stack) === 0)
  const dest = operand(stack)
  if (sub === WasmMisc.MemoryInit) {
    const segment = body.leb()
    check(!layout.copied.has(segment) && layout.lengths[segment] === length)
    layout.copied.add(segment)
    if (layout.tls !== undefined && layout.template === undefined) {
      check(dest === layout.tls)
      layout.template = segment
    }
  } else
    check(
      sub === WasmMisc.MemoryFill && (layout.tls === undefined || layout.template !== undefined),
    )
  if (helper !== Helper.Fill) body.index(0)
  layout.ranges.push({ start: dest, end: dest + length })
}

function placements(body: Cursor, constants: Map<number, number>, layout: Layout, address: number) {
  const stack: number[] = []
  for (;;) {
    const op = operands(body, constants, stack)
    if (op === Op.PrefixMisc || op === Op.Call) write(body, op, stack, layout)
    else if (op === Op.GlobalSet) {
      check(layout.tls === undefined && layout.mutableI32.has(body.leb()))
      layout.tls = operand(stack)
    } else {
      check(op === Op.PrefixAtomic)
      check(atomic(body, WasmAtomic.StoreFirst, stack, Guard.Complete) === address)
      break
    }
  }
  check(layout.copied.size === layout.lengths.length)
  check(layout.tls === undefined || layout.template !== undefined)
  check(operands(body, constants, stack) === Op.PrefixAtomic)
  check(atomic(body, WasmAtomic.Notify, stack, WakeAll) === address)
  body.expect(Op.Drop, Op.Br, 1, Op.End)
}

function initializer(body: Cursor, constants: Map<number, number>, layout: Layout, wait: number) {
  for (let i = 0; i < 3; i++) body.expect(Op.Block, WASM_BLOCK_VOID)
  const stack: number[] = []
  check(operands(body, constants, stack) === Op.PrefixAtomic)
  const address = atomic(body, WasmAtomic.CmpxchgFirst, stack, Guard.Copying)
  check(address % WordBytes === 0)
  layout.ranges.push({ start: address, end: address + WordBytes })
  body.expect(Op.BrTable, 2, 0, 1, 2, Op.End)
  placements(body, constants, layout, address)
  check(operands(body, constants, stack) === Op.I64Const)
  body.expect(InfiniteTimeout, Op.I32Const)
  check(
    operand(stack) === Guard.Copying && operand(stack) + body.i32() === address && !stack.length,
  )
  body.expect(Op.Call)
  body.index(wait)
  body.expect(Op.Drop, Op.End)
  while (body.bytes[body.at] === Op.PrefixMisc) {
    body.expect(Op.PrefixMisc, WasmMisc.DataDrop)
    const index = body.leb()
    check(index !== layout.template && layout.copied.delete(index))
  }
  check(layout.copied.size === Number(layout.template !== undefined))
  body.expect(Op.End)
  check(body.at === body.bytes.length)
  return address
}

function imports(command: Command): number {
  const fatal = command.functions.length - WaitWrappers - 1
  for (const [offset, name] of [
    WASM_FATAL_IMPORT,
    WasmWaitImport.Wait32,
    WasmWaitImport.Wait64,
  ].entries()) {
    const entry = command.functions[fatal + offset]
    check(entry?.module === WasmImportModule.RuntimeProc && entry.name === name)
  }
  return fatal
}

/** Hold only offsets while validating the special bodies before the rest. */
function functionBodies(command: Command) {
  const code = section(command, WasmSection.Code)
  const count = code.leb()
  const first = command.functions.length
  const offsets = new Uint32Array(count)
  for (let i = 0; i < count; i++) {
    offsets[i] = code.at
    code.skip(code.leb())
  }
  return {
    first,
    wait: first + count - WaitWrappers,
    body(index: number) {
      const offset = offsets[index - first]
      check(offset !== undefined)
      code.at = offset
      const length = code.leb()
      return new Cursor(code.bytes.subarray(code.at, code.at + length), invalid)
    },
    scan(index: number, policy: CodePolicy) {
      const offset = offsets[index - first]
      check(offset !== undefined)
      code.at = offset
      const length = code.leb()
      scanFunctionBody(code, code.at + length, policy)
    },
  }
}

export function inspectInitializer(command: Command, initialPages: number): InitializerGuard {
  const start = section(command, WasmSection.Start).leb()
  for (const index of command.definitions.values()) check(index !== start)
  checkTables(command, start)
  checkElements(command, start)
  const { constants, countdown, mutableI32 } = globalFacts(command, start)
  const fatal = imports(command)
  const { first, wait, body, scan } = functionBodies(command)
  waitWrapper(body(wait), fatal + 1)
  waitWrapper(body(wait + 1), fatal + 2)
  adapter(
    body(command.definitions.get(ContinuationAbi.exports.rewind_thread)!),
    command,
    fatal,
    countdown,
  )
  const init = body(start)
  skipLocals(init)
  fatalGate(init, fatal)
  checkpoint(init, fatal, countdown)
  const layout: Layout = {
    helpers: first,
    mutableI32,
    lengths: dataLengths(command),
    copied: new Set(),
    ranges: [],
  }
  const address = initializer(init, constants, layout, wait)
  let end = 0
  layout.ranges.sort((a, b) => a.start - b.start || a.end - b.end)
  for (const range of layout.ranges) {
    check(range.start >= end && range.end <= initialPages * PAGE_BYTES)
    end = range.end
  }
  const policy = { start, template: layout.template }
  for (let index = first; index < wait; index++) {
    if (index === start) continue
    scan(index, policy)
  }
  return Object.freeze({ address, complete: Guard.Complete })
}
