import { WasmSection, WasmValType } from "../memory/wasm-format.js"
import { ExecutableFormatError } from "../proc/start-failure.js"
import { ContinuationAbi } from "./continuation-abi.js"

/** Maximum interrupt countdown interval (`i32::MAX`), matching `crates/wafflify/src/interrupt/mod.rs`. */
const MAX_INTERRUPT_INTERVAL = 0x7fff_ffff
/** Maximum continuation record size (`1 MiB`), matching `crates/wafflify/src/runtime.rs`. */
const MAX_RECORD_BYTES = 1024 * 1024
const WASM_HEADER_BYTES = 8
const WASM_MAGIC_0 = 0x00
const WASM_MAGIC_1 = 0x61
const WASM_MAGIC_2 = 0x73
const WASM_MAGIC_3 = 0x6d
const WASM_VERSION_1 = 0x01
const LEB_DATA_MASK = 0x7f
const LEB_CONT_BIT = 0x80
const LEB_MAX_BYTES = 5
const LEB_LAST_BYTE_MAX = 0x0f
const LEB_BITS_PER_BYTE = 7

/** Hard decode bounds matching `crates/wafflify/src/rewind_map.rs`. */
const DecodeLimit = Object.freeze({
  MAX_SAVED_GLOBALS: 1_000_000,
  MAX_ACCESSOR_ENTRIES: 1_000_000,
  MAX_GUEST_TABLES: 100_000,
  MAX_LAYOUTS: 1_000_000,
  MAX_LAYOUT_VALUES: 1_000_000,
  MAX_CLOSURES: 1_000_000,
  MAX_SITES_PER_CLOSURE: 1_000_000,
} as const)

const HoleFlag = Object.freeze({
  FATAL: 1 << 0,
  RAW_WAITS: 1 << 1,
  START: 1 << 2,
  START_WRAPPER: 1 << 3,
} as const)
const HOLE_FLAGS_MASK =
  HoleFlag.FATAL | HoleFlag.RAW_WAITS | HoleFlag.START | HoleFlag.START_WRAPPER

const OptFuncFlag = Object.freeze({
  RECORD_HELPERS: 1 << 0,
  THREAD_ROOT: 1 << 1,
  WAIT_WRAPPERS: 1 << 2,
} as const)
const OPT_FLAGS_MASK =
  OptFuncFlag.RECORD_HELPERS | OptFuncFlag.THREAD_ROOT | OptFuncFlag.WAIT_WRAPPERS

const ClosureFlag = Object.freeze({
  LAZY: 1 << 0,
  EAGER: 1 << 1,
  COMPACT: 1 << 2,
  ALL_LIVE: 1 << 3,
} as const)
const CLOSURE_FLAGS_MASK =
  ClosureFlag.LAZY | ClosureFlag.EAGER | ClosureFlag.COMPACT | ClosureFlag.ALL_LIVE

const ValueWidth = Object.freeze({
  I32: 4,
  F32: 4,
  I64: 8,
  F64: 8,
  V128: 16,
} as const)

/** Interrupt profile byte in `wafflify.rewind_map`. */
export const MapProfile = Object.freeze({
  Uninstrumented: 0,
  Ordinary: 1,
  Supervised: 2,
} as const)
export type MapProfile = (typeof MapProfile)[keyof typeof MapProfile]

/** Interrupt policy byte in `wafflify.rewind_map`. */
export const MapPolicy = Object.freeze({
  Countdown: 0,
  Entry: 1,
} as const)
export type MapPolicy = (typeof MapPolicy)[keyof typeof MapPolicy]

/** Wire order of the five numeric global accessor groups. */
export const NumericTypeSlot = Object.freeze({
  I32: 0,
  I64: 1,
  F32: 2,
  F64: 3,
  V128: 4,
} as const)
export type NumericTypeSlot = (typeof NumericTypeSlot)[keyof typeof NumericTypeSlot]

export const NUMERIC_TYPE_SLOTS: readonly NumericTypeSlot[] = Object.freeze([
  NumericTypeSlot.I32,
  NumericTypeSlot.I64,
  NumericTypeSlot.F32,
  NumericTypeSlot.F64,
  NumericTypeSlot.V128,
])

type NumericValType =
  | typeof WasmValType.I32
  | typeof WasmValType.I64
  | typeof WasmValType.F32
  | typeof WasmValType.F64
  | typeof WasmValType.V128

export const ClosureKind = Object.freeze({
  Untouched: "untouched",
  Eager: "eager",
  Lazy: "lazy",
} as const)

type ClosureKindValue =
  | { readonly kind: typeof ClosureKind.Untouched }
  | { readonly kind: typeof ClosureKind.Eager; readonly copyFidx: number }
  | { readonly kind: typeof ClosureKind.Lazy }

interface TypeAccessors {
  readonly getFidx: number | undefined
  readonly getHiFidx: number | undefined
  readonly getGlobals: readonly number[]
  readonly setFidx: number | undefined
  readonly setGlobals: readonly number[]
}

interface GuestTable {
  readonly tableIdx: number
  readonly minimum: number
  readonly maximum: number | undefined
}

interface LayoutEntry {
  readonly saveFidx: number
  readonly restoreFidx: number
  readonly recordBytes: number
  readonly types: readonly NumericValType[]
}

export interface ClosureEntry {
  readonly finalFuncIdx: number
  readonly kind: ClosureKindValue
  readonly compact: boolean
  readonly allLive: boolean
  readonly origLocalCount: number
  readonly siteCount: number
  readonly siteLayouts: readonly number[]
}

interface SavedGlobal {
  readonly index: number
  readonly valType: NumericValType
}

export interface RewindMap {
  readonly abiRevision: number
  readonly profile: MapProfile
  readonly policy: MapPolicy
  readonly interval: number
  readonly totalFunctions: number
  readonly importedFunctions: number
  readonly fatalFidx: number | undefined
  readonly rawWaitFidxs: readonly [number, number] | undefined
  readonly startFidx: number | undefined
  readonly startWrapperFidx: number | undefined
  readonly modeGlobal: number
  readonly topGlobal: number
  readonly chunkGlobal: number
  readonly limitGlobal: number
  readonly startedGlobal: number
  readonly arenaGlobal: number
  readonly abiGlobal: number
  readonly countdownGlobal: number | undefined
  readonly globalsPayloadBytes: number
  readonly savedGlobals: readonly SavedGlobal[]
  readonly accessors: readonly [
    TypeAccessors,
    TypeAccessors,
    TypeAccessors,
    TypeAccessors,
    TypeAccessors,
  ]
  readonly leafFidx: number
  readonly rootWrapperFidx: number
  readonly rewindFidx: number
  readonly growFidx: number
  readonly popChunkFidx: number
  readonly recordHelpers: readonly [number, number] | undefined
  readonly threadRoots: readonly [number, number] | undefined
  readonly waitWrappers: readonly [number, number] | undefined
  readonly copiesTableIdx: number
  readonly funcsTableIdx: number
  readonly guestTables: readonly GuestTable[]
  readonly tagCount: number
  readonly layouts: readonly LayoutEntry[]
  readonly closures: readonly ClosureEntry[]
}

function fail(reason: string): never {
  throw new ExecutableFormatError(`invalid wafflify.rewind_map: ${reason}`)
}

class MapReader {
  at = 0
  readonly bytes: Uint8Array
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }
  get eof(): boolean {
    return this.at === this.bytes.length
  }
  byte(): number {
    const value = this.bytes[this.at]
    if (value === undefined) fail("unexpected end of section")
    this.at++
    return value
  }
  u32(): number {
    let result = 0
    for (let index = 0; index < LEB_MAX_BYTES; index++) {
      const byte = this.byte()
      if (index === LEB_MAX_BYTES - 1 && byte > LEB_LAST_BYTE_MAX) fail("u32 overflow")
      result += (byte & LEB_DATA_MASK) * 2 ** (LEB_BITS_PER_BYTE * index)
      if ((byte & LEB_CONT_BIT) === 0) return result >>> 0
    }
    fail("u32 overflow")
  }
  boolByte(): boolean {
    const value = this.byte()
    if (value === 0) return false
    if (value === 1) return true
    fail(`invalid boolean byte ${value}`)
  }
  take(length: number): Uint8Array {
    if (length > this.bytes.length - this.at) fail("truncated payload")
    const slice = this.bytes.subarray(this.at, this.at + length)
    this.at += length
    return slice
  }
  fidx(totalFunctions: number): number {
    const value = this.u32()
    if (value >= totalFunctions)
      fail(`function index ${value} >= total_functions ${totalFunctions}`)
    return value
  }
  optFidx(present: boolean, totalFunctions: number): number | undefined {
    return present ? this.fidx(totalFunctions) : undefined
  }
  optPair(present: boolean, totalFunctions: number): readonly [number, number] | undefined {
    if (!present) return undefined
    return Object.freeze([this.fidx(totalFunctions), this.fidx(totalFunctions)] as const)
  }
}

function decodeProfile(value: number): MapProfile {
  if (
    value === MapProfile.Uninstrumented ||
    value === MapProfile.Ordinary ||
    value === MapProfile.Supervised
  )
    return value
  fail(`invalid interrupt profile ${value}`)
}

function decodePolicy(value: number): MapPolicy {
  if (value === MapPolicy.Countdown || value === MapPolicy.Entry) return value
  fail(`invalid interrupt policy ${value}`)
}

function decodeNumericValType(byte: number): NumericValType {
  if (
    byte === WasmValType.I32 ||
    byte === WasmValType.I64 ||
    byte === WasmValType.F32 ||
    byte === WasmValType.F64 ||
    byte === WasmValType.V128
  )
    return byte
  fail(`invalid numeric value type 0x${byte.toString(16)}`)
}

function valueWidth(valType: NumericValType): number {
  switch (valType) {
    case WasmValType.I32:
      return ValueWidth.I32
    case WasmValType.F32:
      return ValueWidth.F32
    case WasmValType.I64:
      return ValueWidth.I64
    case WasmValType.F64:
      return ValueWidth.F64
    case WasmValType.V128:
      return ValueWidth.V128
  }
}

function validateHeader(
  profile: MapProfile,
  policy: MapPolicy,
  interval: number,
  fatalFidx: number | undefined,
  rawWaitFidxs: readonly [number, number] | undefined,
): void {
  if (profile === MapProfile.Uninstrumented) {
    if (policy !== MapPolicy.Countdown || interval !== 0)
      fail("uninstrumented profile must carry policy=0 and interval=0")
  } else if (interval === 0 || interval > MAX_INTERRUPT_INTERVAL) {
    fail("interval out of range")
  }
  if ((fatalFidx !== undefined) !== (profile !== MapProfile.Uninstrumented))
    fail("fatal hole disagrees with profile")
  if ((rawWaitFidxs !== undefined) !== (profile === MapProfile.Supervised))
    fail("raw wait holes disagree with profile")
}

function decodeSavedGlobals(
  reader: MapReader,
  expectedPayloadBytes: number,
): readonly SavedGlobal[] {
  const count = reader.u32()
  if (count > DecodeLimit.MAX_SAVED_GLOBALS) fail("saved globals count exceeds limit")
  const out: SavedGlobal[] = []
  let computed = 0
  let prev = -1
  for (let i = 0; i < count; i++) {
    const index = reader.u32()
    if (index <= prev) fail("saved globals must be strictly increasing")
    prev = index
    const valType = decodeNumericValType(reader.byte())
    computed += valueWidth(valType)
    if (computed > 0xffff_ffff) fail("globals payload overflow")
    out.push(Object.freeze({ index, valType }))
  }
  if (computed !== expectedPayloadBytes) fail("globals_payload_bytes mismatch")
  return Object.freeze(out)
}

function decodeStrictlyIncreasing(reader: MapReader, count: number): readonly number[] {
  if (count > DecodeLimit.MAX_ACCESSOR_ENTRIES) fail("accessor entry count exceeds limit")
  const out: number[] = []
  let prev = -1
  for (let i = 0; i < count; i++) {
    const value = reader.u32()
    if (value <= prev) fail("accessor globals must be strictly increasing")
    prev = value
    out.push(value)
  }
  return Object.freeze(out)
}

function decodeAccessors(reader: MapReader, totalFunctions: number): RewindMap["accessors"] {
  const groups: TypeAccessors[] = []
  for (const slot of NUMERIC_TYPE_SLOTS) {
    const isV128 = slot === NumericTypeSlot.V128
    const getCount = reader.u32()
    const getFidx = getCount > 0 ? reader.fidx(totalFunctions) : undefined
    const getHiFidx = getCount > 0 && isV128 ? reader.fidx(totalFunctions) : undefined
    const getGlobals = getCount > 0 ? decodeStrictlyIncreasing(reader, getCount) : Object.freeze([])
    const setCount = reader.u32()
    const setFidx = setCount > 0 ? reader.fidx(totalFunctions) : undefined
    const setGlobals = setCount > 0 ? decodeStrictlyIncreasing(reader, setCount) : Object.freeze([])
    groups.push(Object.freeze({ getFidx, getHiFidx, getGlobals, setFidx, setGlobals }))
  }
  return Object.freeze(groups) as unknown as RewindMap["accessors"]
}

function decodeGuestTables(
  reader: MapReader,
  copiesTableIdx: number,
  funcsTableIdx: number,
): readonly GuestTable[] {
  const count = reader.u32()
  if (count > DecodeLimit.MAX_GUEST_TABLES) fail("guest table count exceeds limit")
  const out: GuestTable[] = []
  let prev = -1
  for (let i = 0; i < count; i++) {
    const tableIdx = reader.u32()
    if (tableIdx <= prev) fail("guest tables must be strictly increasing")
    if (tableIdx === copiesTableIdx || tableIdx === funcsTableIdx)
      fail("guest table collides with compiler table")
    prev = tableIdx
    const minimum = reader.u32()
    const hasMax = reader.boolByte()
    const maximum = hasMax ? reader.u32() : undefined
    if (maximum !== undefined && maximum < minimum) fail("guest table maximum < minimum")
    out.push(Object.freeze({ tableIdx, minimum, maximum }))
  }
  return Object.freeze(out)
}

function decodeLayouts(reader: MapReader, totalFunctions: number): readonly LayoutEntry[] {
  const count = reader.u32()
  if (count > DecodeLimit.MAX_LAYOUTS) fail("layout count exceeds limit")
  const out: LayoutEntry[] = []
  for (let i = 0; i < count; i++) {
    const saveFidx = reader.fidx(totalFunctions)
    const restoreFidx = reader.fidx(totalFunctions)
    const recordBytes = reader.u32()
    const typeCount = reader.u32()
    if (typeCount > DecodeLimit.MAX_LAYOUT_VALUES) fail("layout value count exceeds limit")
    const types: NumericValType[] = []
    let payload = 0
    for (let j = 0; j < typeCount; j++) {
      const valType = decodeNumericValType(reader.byte())
      payload += valueWidth(valType)
      types.push(valType)
    }
    const expected = payload + ContinuationAbi.record.trailer_bytes
    if (recordBytes !== expected || recordBytes > MAX_RECORD_BYTES)
      fail("layout record_bytes mismatch")
    out.push(
      Object.freeze({
        saveFidx,
        restoreFidx,
        recordBytes,
        types: Object.freeze(types),
      }),
    )
  }
  return Object.freeze(out)
}

function decodeClosureKind(
  reader: MapReader,
  flags: number,
  siteCount: number,
  totalFunctions: number,
): ClosureKindValue {
  const isLazy = (flags & ClosureFlag.LAZY) !== 0
  const isEager = (flags & ClosureFlag.EAGER) !== 0
  if (isLazy && isEager) fail("closure cannot be both lazy and eager")
  if (isEager) {
    if (siteCount === 0) fail("eager closure must have site_count > 0")
    return Object.freeze({ kind: ClosureKind.Eager, copyFidx: reader.fidx(totalFunctions) })
  }
  if (isLazy) {
    if (siteCount === 0) fail("lazy closure must have site_count > 0")
    return Object.freeze({ kind: ClosureKind.Lazy })
  }
  const compact = (flags & ClosureFlag.COMPACT) !== 0
  const allLive = (flags & ClosureFlag.ALL_LIVE) !== 0
  if (siteCount !== 0 || compact || allLive)
    fail("untouched closure must have site_count == 0 and clear flags")
  return Object.freeze({ kind: ClosureKind.Untouched })
}

function decodeClosures(
  reader: MapReader,
  totalFunctions: number,
  layoutCount: number,
): readonly ClosureEntry[] {
  const count = reader.u32()
  if (count > DecodeLimit.MAX_CLOSURES) fail("closure count exceeds limit")
  const out: ClosureEntry[] = []
  for (let i = 0; i < count; i++) {
    const finalFuncIdx = reader.fidx(totalFunctions)
    const flags = reader.byte()
    if ((flags & ~CLOSURE_FLAGS_MASK) !== 0) fail("unknown closure flags")
    const compact = (flags & ClosureFlag.COMPACT) !== 0
    const allLive = (flags & ClosureFlag.ALL_LIVE) !== 0
    const origLocalCount = reader.u32()
    const siteCount = reader.u32()
    if (siteCount > DecodeLimit.MAX_SITES_PER_CLOSURE) fail("site count exceeds limit")
    const kind = decodeClosureKind(reader, flags, siteCount, totalFunctions)
    let layoutEntries = siteCount
    if (siteCount > 0 && compact) layoutEntries = 1
    const siteLayouts: number[] = []
    for (let j = 0; j < layoutEntries; j++) {
      const layoutId = reader.u32()
      if (layoutId >= layoutCount) fail("site layout_id out of range")
      siteLayouts.push(layoutId)
    }
    out.push(
      Object.freeze({
        finalFuncIdx,
        kind,
        compact,
        allLive,
        origLocalCount,
        siteCount,
        siteLayouts: Object.freeze(siteLayouts),
      }),
    )
  }
  return Object.freeze(out)
}

/** Strictly decode a `wafflify.rewind_map` custom-section payload. */
export function decodeRewindMap(bytes: Uint8Array): RewindMap {
  const reader = new MapReader(bytes)
  const abiRevision = reader.u32()
  if (abiRevision !== ContinuationAbi.abi_revision)
    fail(`unsupported ABI revision ${abiRevision}, expected ${ContinuationAbi.abi_revision}`)
  const profile = decodeProfile(reader.byte())
  const policy = decodePolicy(reader.byte())
  const interval = reader.u32()
  const totalFunctions = reader.u32()
  const importedFunctions = reader.u32()
  if (importedFunctions > totalFunctions) fail("imported_functions exceeds total_functions")

  const holeFlags = reader.byte()
  if ((holeFlags & ~HOLE_FLAGS_MASK) !== 0) fail("unknown hole flags")
  const fatalFidx = reader.optFidx((holeFlags & HoleFlag.FATAL) !== 0, totalFunctions)
  const rawWaitFidxs = reader.optPair((holeFlags & HoleFlag.RAW_WAITS) !== 0, totalFunctions)
  const startFidx = reader.optFidx((holeFlags & HoleFlag.START) !== 0, totalFunctions)
  const startWrapperFidx = reader.optFidx(
    (holeFlags & HoleFlag.START_WRAPPER) !== 0,
    totalFunctions,
  )
  validateHeader(profile, policy, interval, fatalFidx, rawWaitFidxs)

  const modeGlobal = reader.u32()
  const topGlobal = reader.u32()
  const chunkGlobal = reader.u32()
  const limitGlobal = reader.u32()
  const startedGlobal = reader.u32()
  const arenaGlobal = reader.u32()
  const abiGlobal = reader.u32()
  const hasCountdown = reader.boolByte()
  if (hasCountdown !== (profile !== MapProfile.Uninstrumented))
    fail("countdown presence disagrees with profile")
  const countdownGlobal = hasCountdown ? reader.u32() : undefined

  const globalsPayloadBytes = reader.u32()
  const savedGlobals = decodeSavedGlobals(reader, globalsPayloadBytes)
  const accessors = decodeAccessors(reader, totalFunctions)

  const leafFidx = reader.fidx(totalFunctions)
  const rootWrapperFidx = reader.fidx(totalFunctions)
  const rewindFidx = reader.fidx(totalFunctions)
  const growFidx = reader.fidx(totalFunctions)
  const popChunkFidx = reader.fidx(totalFunctions)

  const optFlags = reader.byte()
  if ((optFlags & ~OPT_FLAGS_MASK) !== 0) fail("unknown optional function flags")
  const recordHelpers = reader.optPair(
    (optFlags & OptFuncFlag.RECORD_HELPERS) !== 0,
    totalFunctions,
  )
  const threadRoots = reader.optPair((optFlags & OptFuncFlag.THREAD_ROOT) !== 0, totalFunctions)
  const waitWrappers = reader.optPair((optFlags & OptFuncFlag.WAIT_WRAPPERS) !== 0, totalFunctions)
  if ((waitWrappers !== undefined) !== (profile === MapProfile.Supervised))
    fail("wait_wrappers presence disagrees with profile")

  const copiesTableIdx = reader.u32()
  const funcsTableIdx = reader.u32()
  if (copiesTableIdx === funcsTableIdx) fail("copies and funcs table indices collide")
  const guestTables = decodeGuestTables(reader, copiesTableIdx, funcsTableIdx)
  const tagCount = reader.u32()
  const layouts = decodeLayouts(reader, totalFunctions)
  const closures = decodeClosures(reader, totalFunctions, layouts.length)
  if (!reader.eof) fail("trailing bytes in rewind_map")

  return Object.freeze({
    abiRevision,
    profile,
    policy,
    interval,
    totalFunctions,
    importedFunctions,
    fatalFidx,
    rawWaitFidxs,
    startFidx,
    startWrapperFidx,
    modeGlobal,
    topGlobal,
    chunkGlobal,
    limitGlobal,
    startedGlobal,
    arenaGlobal,
    abiGlobal,
    countdownGlobal,
    globalsPayloadBytes,
    savedGlobals,
    accessors,
    leafFidx,
    rootWrapperFidx,
    rewindFidx,
    growFidx,
    popChunkFidx,
    recordHelpers,
    threadRoots,
    waitWrappers,
    copiesTableIdx,
    funcsTableIdx,
    guestTables,
    tagCount,
    layouts,
    closures,
  })
}

const sectionDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Extract and decode the single `wafflify.rewind_map` custom section from a Wasm binary. */
export function extractRewindMap(wasm: Uint8Array): RewindMap {
  const reader = new MapReader(wasm)
  const header = reader.take(WASM_HEADER_BYTES)
  if (
    header[0] !== WASM_MAGIC_0 ||
    header[1] !== WASM_MAGIC_1 ||
    header[2] !== WASM_MAGIC_2 ||
    header[3] !== WASM_MAGIC_3 ||
    header[4] !== WASM_VERSION_1
  )
    fail("invalid wasm header")
  let found: Uint8Array | undefined
  while (!reader.eof) {
    const id = reader.byte()
    const payload = reader.take(reader.u32())
    if (id !== WasmSection.Custom) continue
    const custom = new MapReader(payload)
    let name: string
    try {
      name = sectionDecoder.decode(custom.take(custom.u32()))
    } catch {
      continue
    }
    if (name !== ContinuationAbi.companion.rewind_map_section) continue
    if (found !== undefined) fail("duplicate rewind_map custom section")
    found = payload.subarray(custom.at)
  }
  if (!found) fail("missing rewind_map custom section")
  return decodeRewindMap(found)
}

/** Return the layout ID for `siteId` of `closure`, or `undefined` if out of range. */
export function layoutForSite(closure: ClosureEntry, siteId: number): number | undefined {
  if (siteId < 0 || siteId >= closure.siteCount) return undefined
  return closure.compact ? closure.siteLayouts[0] : closure.siteLayouts[siteId]
}

/** Return sorted, deduplicated lazy ordinals declared in `map`. */
export function lazyOrdinalsOf(map: RewindMap): readonly number[] {
  const ordinals: number[] = []
  for (let ordinal = 0; ordinal < map.closures.length; ordinal++) {
    if (map.closures[ordinal]!.kind.kind === ClosureKind.Lazy) ordinals.push(ordinal)
  }
  return Object.freeze(ordinals)
}
