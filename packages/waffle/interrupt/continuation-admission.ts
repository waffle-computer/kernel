import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import { Cursor, instruction } from "../memory/code.js"
import {
  declareThreadModule,
  decodeWasmLimits,
  inspectStaticCommand,
  moduleMemoryDeclarations,
  type WasmLimits,
} from "../memory/declarations.js"
import {
  PREPARE_SLEEP_EXPORT,
  WasmSleepImport,
  WasmImportKind,
  WasmOp,
  WasiThreads,
  WasmValType,
  WasmMutability,
  WasmSection,
  WASM_F32_BYTES,
  WASM_F64_BYTES,
  WASM_V128_BYTES,
} from "../memory/wasm-format.js"
import { ExecutableFormatError } from "../proc/start-failure.js"
import { activeDataRange, type ActiveDataRange } from "../memory/active-data.js"
import { ContinuationAbi as abi } from "./continuation-abi.js"
import {
  extractRewindMap,
  MapProfile,
  NUMERIC_TYPE_SLOTS,
  NumericTypeSlot,
  type RewindMap,
} from "./rewind-map.js"

type StaticCommand = NonNullable<ReturnType<typeof inspectStaticCommand>>
type Globals = NonNullable<ReturnType<StaticCommand["global"]>>

const TABLE_INITIALIZER = 0x40
const TABLE_HAS_MAXIMUM = 1
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function fail(reason: string): never {
  throw new ExecutableFormatError(reason)
}

function skipImmediate(reader: Globals["body"], op: number): void {
  switch (op) {
    case WasmOp.I32Const:
    case WasmOp.I64Const:
    case WasmOp.GlobalGet:
    case WasmOp.RefNull:
    case WasmOp.RefFunc:
      while (reader.byte() >= 128) {
        /* signed or unsigned LEB */
      }
      return
    case WasmOp.F32Const:
      reader.take(WASM_F32_BYTES)
      return
    case WasmOp.F64Const:
      reader.take(WASM_F64_BYTES)
      return
    case WasmOp.PrefixSimd:
      reader.u32()
      reader.take(WASM_V128_BYTES)
      return
    default:
      if (op >= WasmOp.NumericFirst && op <= WasmOp.NumericLast) return
      fail("unsupported continuation global initializer")
  }
}

function validRevision(
  global: Globals | undefined,
  importedGlobals: number,
  expectedGlobalIndex: number,
): boolean {
  if (!global || global.index !== expectedGlobalIndex) return false
  const definedIndex = global.index - importedGlobals
  if (definedIndex < 0) return false
  const { body } = global
  if (body.u32() <= definedIndex) return false
  for (let i = 0; i < definedIndex; i++) {
    const type = body.byte()
    if (type === WasmValType.Ref || type === WasmValType.RefNull) return false
    body.byte()
    for (let op = body.byte(); op !== WasmOp.End; op = body.byte()) skipImmediate(body, op)
  }
  return (
    body.byte() === WasmValType.I32 &&
    body.byte() === WasmMutability.Const &&
    body.byte() === WasmOp.I32Const &&
    body.u32() === abi.abi_revision &&
    body.byte() === WasmOp.End
  )
}

interface ParsedExport {
  readonly kind: number
  readonly index: number
}

function parseExports(command: StaticCommand): Map<string, ParsedExport> {
  const bytes = command.sections.get(WasmSection.Export)
  const out = new Map<string, ParsedExport>()
  if (!bytes) return out
  const cursor = new Cursor(bytes, fail)
  const count = cursor.leb()
  for (let i = 0; i < count; i++) {
    const len = cursor.leb()
    const start = cursor.at
    cursor.skip(len)
    const name = utf8.decode(cursor.bytes.subarray(start, start + len))
    const kind = cursor.byte()
    const index = cursor.leb()
    out.set(name, { kind, index })
  }
  if (cursor.at !== cursor.bytes.length) fail("trailing export section bytes")
  return out
}

function parseTables(command: StaticCommand): readonly WasmLimits[] {
  const bytes = command.sections.get(WasmSection.Table)
  if (!bytes) return []
  const cursor = new Cursor(bytes, fail)
  const count = cursor.leb()
  const out: WasmLimits[] = []
  for (let i = 0; i < count; i++) {
    const initialized = cursor.bytes[cursor.at] === TABLE_INITIALIZER
    if (initialized) cursor.expect(TABLE_INITIALIZER, 0)
    cursor.expect(WasmValType.FuncRef)
    const limits = decodeWasmLimits(
      () => cursor.leb(),
      (flags) => {
        if (flags > TABLE_HAS_MAXIMUM) fail("invalid continuation table limits")
      },
    )
    if (initialized) {
      while (cursor.bytes[cursor.at] !== WasmOp.End) instruction(cursor)
      cursor.skip(1)
    }
    out.push(limits)
  }
  if (cursor.at !== cursor.bytes.length) fail("trailing table section bytes")
  return out
}

function countDefinedTags(command: StaticCommand): number {
  const bytes = command.sections.get(WasmSection.Tag)
  if (!bytes) return 0
  return new Cursor(bytes, fail).leb()
}

interface ParsedGlobal {
  readonly valType: number
  readonly mutable: boolean
}

function readGlobalValType(cursor: Cursor): number {
  const type = cursor.byte()
  if (type === WasmValType.Ref || type === WasmValType.RefNull) cursor.leb()
  return type
}

function skipImportLimits(cursor: Cursor): void {
  const flags = cursor.leb()
  cursor.leb()
  if (flags & TABLE_HAS_MAXIMUM) cursor.leb()
}

function parseImportedGlobals(command: StaticCommand, out: ParsedGlobal[]): void {
  const bytes = command.sections.get(WasmSection.Import)
  if (!bytes) return
  const cursor = new Cursor(bytes, fail)
  const count = cursor.leb()
  for (let i = 0; i < count; i++) {
    cursor.skip(cursor.leb())
    cursor.skip(cursor.leb())
    const kind = cursor.byte()
    if (kind === WasmImportKind.Function) {
      cursor.leb()
      continue
    }
    if (kind === WasmImportKind.Memory) {
      skipImportLimits(cursor)
      continue
    }
    if (kind === WasmImportKind.Tag) {
      cursor.byte()
      cursor.leb()
      continue
    }
    if (kind === WasmImportKind.Table) {
      readGlobalValType(cursor)
      skipImportLimits(cursor)
      continue
    }
    if (kind === WasmImportKind.Global) {
      const valType = readGlobalValType(cursor)
      const mut = cursor.byte()
      if (mut !== WasmMutability.Const && mut !== WasmMutability.Var)
        fail("invalid imported global mutability")
      out.push({ valType, mutable: mut === WasmMutability.Var })
      continue
    }
    fail("unsupported continuation import kind")
  }
  if (cursor.at !== cursor.bytes.length) fail("trailing import section bytes")
}

function parseDefinedGlobals(command: StaticCommand, out: ParsedGlobal[]): void {
  const bytes = command.sections.get(WasmSection.Global)
  if (!bytes) return
  const cursor = new Cursor(bytes, fail)
  const count = cursor.leb()
  for (let i = 0; i < count; i++) {
    const valType = readGlobalValType(cursor)
    const mut = cursor.byte()
    if (mut !== WasmMutability.Const && mut !== WasmMutability.Var)
      fail("invalid defined global mutability")
    while (cursor.bytes[cursor.at] !== WasmOp.End) instruction(cursor)
    cursor.skip(1)
    out.push({ valType, mutable: mut === WasmMutability.Var })
  }
  if (cursor.at !== cursor.bytes.length) fail("trailing global section bytes")
}

function parseGlobals(command: StaticCommand): readonly ParsedGlobal[] {
  const out: ParsedGlobal[] = []
  parseImportedGlobals(command, out)
  parseDefinedGlobals(command, out)
  return out
}

const SLOT_VAL_TYPES = Object.freeze([
  WasmValType.I32,
  WasmValType.I64,
  WasmValType.F32,
  WasmValType.F64,
  WasmValType.V128,
] as const)

function requireGlobal(
  globals: readonly ParsedGlobal[],
  index: number,
  expectedType: number,
  expectedMutable: boolean | undefined,
  label: string,
): void {
  const entry = globals[index]
  if (!entry) fail(`continuation ${label} global ${index} out of bounds`)
  if (entry.valType !== expectedType) fail(`continuation ${label} global ${index} type mismatch`)
  if (expectedMutable !== undefined && entry.mutable !== expectedMutable)
    fail(`continuation ${label} global ${index} mutability mismatch`)
}

function validateGlobals(globals: readonly ParsedGlobal[], map: RewindMap): void {
  const passGlobals: Array<readonly [number, boolean, string]> = [
    [map.modeGlobal, true, "mode"],
    [map.topGlobal, true, "top"],
    [map.chunkGlobal, true, "chunk"],
    [map.limitGlobal, true, "limit"],
    [map.startedGlobal, true, "started"],
    [map.arenaGlobal, true, "arena"],
    [map.abiGlobal, false, "abi"],
  ]
  if (map.countdownGlobal !== undefined) {
    passGlobals.push([map.countdownGlobal, true, "countdown"])
  }
  const seenPass = new Set<number>()
  for (const [index, mutable, label] of passGlobals) {
    requireGlobal(globals, index, WasmValType.I32, mutable, label)
    if (seenPass.has(index)) fail(`duplicate continuation pass global ${index}`)
    seenPass.add(index)
  }
  for (const saved of map.savedGlobals) {
    requireGlobal(globals, saved.index, saved.valType, true, "saved")
  }
  for (const slot of NUMERIC_TYPE_SLOTS) {
    const expectedType = SLOT_VAL_TYPES[slot]!
    const group = map.accessors[slot]
    for (const index of group.getGlobals) {
      requireGlobal(globals, index, expectedType, undefined, "accessor getter")
    }
    for (const index of group.setGlobals) {
      requireGlobal(globals, index, expectedType, true, "accessor setter")
    }
  }
}

function requireExportedIndex(
  exports: ReadonlyMap<string, ParsedExport>,
  name: string,
  expectedIndex: number,
): void {
  const entry = exports.get(name)
  if (!entry || entry.kind !== WasmImportKind.Function || entry.index !== expectedIndex)
    fail(`continuation export ${name} index disagrees with rewind_map`)
}

function validateTables(
  exports: ReadonlyMap<string, ParsedExport>,
  tables: readonly WasmLimits[],
  map: RewindMap,
  allowedReserved: Set<string>,
): void {
  const expected = new Map<
    string,
    { readonly idx: number; readonly min: number; readonly max: number | undefined }
  >()
  const { copies_table, funcs_table, guest_table_prefix } = abi.exports
  expected.set(copies_table, {
    idx: map.copiesTableIdx,
    min: map.closures.length,
    max: map.closures.length,
  })
  expected.set(funcs_table, {
    idx: map.funcsTableIdx,
    min: map.totalFunctions,
    max: map.totalFunctions,
  })
  for (const guest of map.guestTables) {
    expected.set(`${guest_table_prefix}${guest.tableIdx}`, {
      idx: guest.tableIdx,
      min: guest.minimum,
      max: guest.maximum,
    })
  }
  for (const [name, spec] of expected) {
    allowedReserved.add(name)
    const entry = exports.get(name)
    const limits = tables[spec.idx]
    if (
      !entry ||
      entry.kind !== WasmImportKind.Table ||
      entry.index !== spec.idx ||
      !limits ||
      limits.initial !== spec.min ||
      limits.maximum !== spec.max
    )
      fail(`continuation table export ${name} does not match rewind_map`)
  }
  for (const [name, entry] of exports) {
    if (entry.kind === WasmImportKind.Table && !expected.has(name))
      fail(`unexpected continuation table export ${name}`)
  }
}

function validateTags(
  command: StaticCommand,
  exports: ReadonlyMap<string, ParsedExport>,
  map: RewindMap,
  allowedReserved: Set<string>,
): void {
  const totalTags = command.importedTags + countDefinedTags(command)
  if (totalTags !== map.tagCount) fail("continuation tag count disagrees with rewind_map")
  for (let index = 0; index < map.tagCount; index++) {
    const name = `${abi.exports.tag_prefix}${index}`
    allowedReserved.add(name)
    const entry = exports.get(name)
    if (!entry || entry.kind !== WasmImportKind.Tag || entry.index !== index)
      fail(`missing or mismatched continuation tag export ${name}`)
  }
}

const ACCESSOR_SPECS = Object.freeze([
  {
    slot: NumericTypeSlot.I32,
    valType: WasmValType.I32,
    getName: abi.exports.get_i32,
    setName: abi.exports.set_i32,
  },
  {
    slot: NumericTypeSlot.I64,
    valType: WasmValType.I64,
    getName: abi.exports.get_i64,
    setName: abi.exports.set_i64,
  },
  {
    slot: NumericTypeSlot.F32,
    valType: WasmValType.F32,
    getName: abi.exports.get_f32,
    setName: abi.exports.set_f32,
  },
  {
    slot: NumericTypeSlot.F64,
    valType: WasmValType.F64,
    getName: abi.exports.get_f64,
    setName: abi.exports.set_f64,
  },
] as const)

function requireExportedFunc(
  command: StaticCommand,
  exports: ReadonlyMap<string, ParsedExport>,
  name: string,
  expectedFidx: number,
  params: readonly number[],
  results: readonly number[],
  allowedReserved: Set<string>,
): void {
  allowedReserved.add(name)
  const entry = exports.get(name)
  if (
    !entry ||
    entry.kind !== WasmImportKind.Function ||
    entry.index !== expectedFidx ||
    !command.matches(name, params, results)
  )
    fail(`invalid continuation accessor export ${name}`)
}

function validateAccessors(
  command: StaticCommand,
  exports: ReadonlyMap<string, ParsedExport>,
  map: RewindMap,
  allowedReserved: Set<string>,
): void {
  const i32 = [WasmValType.I32]
  const i64 = [WasmValType.I64]
  for (const spec of ACCESSOR_SPECS) {
    const group = map.accessors[spec.slot]
    if (group.getGlobals.length > 0) {
      if (group.getFidx === undefined) fail("missing getter index")
      requireExportedFunc(
        command,
        exports,
        spec.getName,
        group.getFidx,
        i32,
        [spec.valType],
        allowedReserved,
      )
    }
    if (group.setGlobals.length > 0) {
      if (group.setFidx === undefined) fail("missing setter index")
      requireExportedFunc(
        command,
        exports,
        spec.setName,
        group.setFidx,
        [spec.valType, WasmValType.I32],
        [],
        allowedReserved,
      )
    }
  }
  const v128 = map.accessors[NumericTypeSlot.V128]
  if (v128.getGlobals.length > 0) {
    if (v128.getFidx === undefined || v128.getHiFidx === undefined) fail("missing v128 getter")
    requireExportedFunc(
      command,
      exports,
      abi.exports.get_v128_lo,
      v128.getFidx,
      i32,
      i64,
      allowedReserved,
    )
    requireExportedFunc(
      command,
      exports,
      abi.exports.get_v128_hi,
      v128.getHiFidx,
      i32,
      i64,
      allowedReserved,
    )
  }
  if (v128.setGlobals.length > 0) {
    if (v128.setFidx === undefined) fail("missing v128 setter")
    requireExportedFunc(
      command,
      exports,
      abi.exports.set_v128,
      v128.setFidx,
      [WasmValType.I32, WasmValType.I64, WasmValType.I64],
      [],
      allowedReserved,
    )
  }
  // Ensure `NUMERIC_TYPE_SLOTS` length matches validated accessors.
  if (map.accessors.length !== NUMERIC_TYPE_SLOTS.length) fail("unexpected accessor table length")
}

/** The two counters travel in the ordinary ABI 2 globals image and its i32 accessors. A supervised
 * image has none, since a program with threads never sleeps. */
function validateSleepTracking(
  command: StaticCommand,
  exports: ReadonlyMap<string, ParsedExport>,
  map: RewindMap,
  allowedReserved: Set<string>,
): void {
  if (map.profile === MapProfile.Supervised) return
  const participates = command.functions.some(
    (entry) => entry.module === abi.imports.host_module && entry.name === WasmSleepImport.RESERVE,
  )
  if (!participates) return

  const counters = [map.abiGlobal + 1, map.abiGlobal + 2]
  const accessors = map.accessors[NumericTypeSlot.I32]
  for (const [position, index] of counters.entries()) {
    const tail = position - counters.length
    const saved = map.savedGlobals.at(tail)
    if (
      saved?.index !== index ||
      saved.valType !== WasmValType.I32 ||
      accessors.getGlobals.at(tail) !== index ||
      accessors.setGlobals.at(tail) !== index
    )
      fail("inconsistent sleep capture counters")
  }
  if (map.countdownGlobal !== map.abiGlobal + counters.length + 1)
    fail("invalid countdown after sleep capture counters")

  // Only the interrupt pass can append functions after the preflight.
  const wrappers = (map.waitWrappers?.length ?? 0) + Number(map.startWrapperFidx !== undefined)
  const i32 = WasmValType.I32
  requireExportedFunc(
    command,
    exports,
    PREPARE_SLEEP_EXPORT,
    map.totalFunctions - wrappers - 1,
    [i32, i32, i32],
    [i32],
    allowedReserved,
  )
}

function validateReservedExportsAndHoles(
  exports: ReadonlyMap<string, ParsedExport>,
  map: RewindMap,
  allowedReserved: ReadonlySet<string>,
): void {
  const holes = new Set<number>()
  if (map.fatalFidx !== undefined) holes.add(map.fatalFidx)
  if (map.rawWaitFidxs !== undefined) {
    holes.add(map.rawWaitFidxs[0])
    holes.add(map.rawWaitFidxs[1])
  }
  if (map.startFidx !== undefined) holes.add(map.startFidx)
  if (map.startWrapperFidx !== undefined) holes.add(map.startWrapperFidx)
  const prefix = abi.companion.reserved_export_prefix
  for (const [name, entry] of exports) {
    if (name.startsWith(prefix) && !allowedReserved.has(name))
      fail(`unexpected reserved continuation export ${name}`)
    if (entry.kind === WasmImportKind.Function && holes.has(entry.index))
      fail(`continuation export ${name} exposes restricted function ${entry.index}`)
  }
}

/** What admission learns about a continuation module and every later fork needs. */
interface ContinuationFacts {
  readonly rewindMap: RewindMap
  /** Known only for a private memory: a shared one is copied, never installed over. */
  readonly activeData: ActiveDataRange | undefined
}

export async function validateContinuation(
  module: WebAssembly.Module,
  bytes: Uint8Array,
  profile: InterruptRewriteProfile,
): Promise<ContinuationFacts> {
  const memory = moduleMemoryDeclarations(module)
  const threaded = profile === InterruptProfile.Supervised
  const expectedProfile = threaded ? MapProfile.Supervised : MapProfile.Ordinary
  const map = extractRewindMap(bytes)
  if (map.profile !== expectedProfile)
    fail("continuation rewind_map profile does not match admission profile")

  const command = inspectStaticCommand(bytes, threaded)
  const { root, state, arena, rewind, rewind_thread, abi_global } = abi.exports
  const i32 = [WasmValType.I32]
  if (
    !command ||
    memory?.length !== 1 ||
    memory[0]?.kind !== (threaded ? "shared" : "private") ||
    command.functions.length !== map.importedFunctions ||
    command.totalFunctions !== map.totalFunctions ||
    !command.matches(root, [], []) ||
    !command.matches(state, [], i32) ||
    !command.matches(arena, [], i32) ||
    !command.matches(rewind, i32, []) ||
    !validRevision(command.global(abi_global), command.importedGlobals, map.abiGlobal)
  )
    fail("invalid continuation command or ABI revision")

  const exports = parseExports(command)
  const tables = parseTables(command)
  const globals = parseGlobals(command)
  const allowedReserved = new Set<string>([state, arena, rewind, abi_global])
  if (threaded) allowedReserved.add(rewind_thread)
  requireExportedIndex(exports, root, map.rootWrapperFidx)
  requireExportedIndex(exports, rewind, map.rewindFidx)
  validateGlobals(globals, map)
  validateTables(exports, tables, map, allowedReserved)
  validateTags(command, exports, map, allowedReserved)
  validateAccessors(command, exports, map, allowedReserved)
  validateSleepTracking(command, exports, map, allowedReserved)
  validateReservedExportsAndHoles(exports, map, allowedReserved)

  if (!threaded) {
    if (
      exports.has(rewind_thread) ||
      exports.has(WasiThreads.Start) ||
      map.threadRoots !== undefined ||
      map.startFidx !== undefined
    )
      fail("threaded continuation requires supervision")
    return { rewindMap: map, activeData: activeDataRange(command.sections, fail) }
  }
  const declaration = command.thread
  if (
    !declaration ||
    !map.threadRoots ||
    map.startFidx === undefined ||
    !command.matches(WasiThreads.Start, [WasmValType.I32, WasmValType.I32], []) ||
    !command.matches(rewind_thread, [WasmValType.I32, WasmValType.I32, WasmValType.I32], [])
  )
    fail("invalid threaded continuation command")
  requireExportedIndex(exports, WasiThreads.Start, map.threadRoots[0])
  requireExportedIndex(exports, rewind_thread, map.threadRoots[1])
  const { inspectInitializer } = await import("./threaded-initializer.js")
  const initializerGuard = inspectInitializer(command, declaration.initialPages)
  declareThreadModule(module, Object.freeze({ ...declaration, initializerGuard }))
  return { rewindMap: map, activeData: undefined }
}
