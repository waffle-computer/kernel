import { expect, test } from "bun:test"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { sha256Hex } from "../interrupt/admitted-store.js"
import {
  ArenaWalkError,
  MAX_WALK_CHUNKS,
  MAX_WALK_FRAMES,
  walkArena,
  walkSparseArena,
} from "../interrupt/arena-walk.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { compileInterruptibleOwned } from "../interrupt/loader-internal.js"
import {
  ClosureKind,
  decodeRewindMap,
  extractRewindMap,
  lazyOrdinalsOf,
  MapPolicy,
  MapProfile,
  type RewindMap,
} from "../interrupt/rewind-map.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import {
  PREPARE_SLEEP_EXPORT,
  WasmImportKind,
  WasmSection,
  WasmValType,
} from "../memory/wasm-format.js"
import { PAGE_BYTES, WASM32_MAX_PAGES } from "../memory/wasm-pages.js"
import { ExecutableFormatError } from "../proc/start-failure.js"
import { uleb } from "./fixtures/n1-wasm-programs.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { threadedForkSource } from "./fixtures/wafflify-threaded.js"

const prepare = await loadWafflify()
const encoder = new TextEncoder()

function buildCustomSection(name: string, payload: readonly number[]): Uint8Array {
  const nameBytes = Array.from(encoder.encode(name))
  const body = uleb(nameBytes.length).concat(nameBytes, payload)
  return new Uint8Array(([WasmSection.Custom] as number[]).concat(uleb(body.length), body))
}

function appendSection(wasm: Uint8Array, section: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(wasm.byteLength + section.byteLength)
  out.set(wasm, 0)
  out.set(section, wasm.byteLength)
  return out
}

function readUleb(bytes: Uint8Array, start: number): readonly [number, number] {
  let value = 0
  let at = start
  for (let shift = 0; ; shift += 7) {
    const byte = bytes[at++]!
    value |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return [value, at]
  }
}

function readCustomSectionName(bytes: Uint8Array, payloadStart: number): readonly [string, number] {
  const [nameLen, nameStart] = readUleb(bytes, payloadStart)
  const nameEnd = nameStart + nameLen
  return [new TextDecoder().decode(bytes.subarray(nameStart, nameEnd)), nameEnd]
}

function stripCustomSection(wasm: Uint8Array, targetName: string): Uint8Array<ArrayBuffer> {
  const out: number[] = Array.from(wasm.subarray(0, 8))
  let at = 8
  while (at < wasm.byteLength) {
    const start = at
    const id = wasm[at++]!
    const [size, payloadStart] = readUleb(wasm, at)
    const payloadEnd = payloadStart + size
    const isTarget =
      id === WasmSection.Custom && readCustomSectionName(wasm, payloadStart)[0] === targetName
    if (!isTarget) {
      for (let i = start; i < payloadEnd; i++) out.push(wasm[i]!)
    }
    at = payloadEnd
  }
  return new Uint8Array(out)
}

function extractRawRewindMapPayload(wasm: Uint8Array): Uint8Array {
  let at = 8
  while (at < wasm.byteLength) {
    const id = wasm[at++]!
    const [size, payloadStart] = readUleb(wasm, at)
    const payloadEnd = payloadStart + size
    if (id === WasmSection.Custom) {
      const [name, contentStart] = readCustomSectionName(wasm, payloadStart)
      if (name === abi.companion.rewind_map_section) return wasm.slice(contentStart, payloadEnd)
    }
    at = payloadEnd
  }
  throw new Error("missing rewind map section")
}

async function samplePreparedFork() {
  const wat = `(module
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
    (import "runtime_proc" "fork_resume" (func $resume (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 2)
    (table 2 funcref)
    (tag $t (param i32))
    (global $g (mut i32) (i32.const 1))
    (func $callee (result i32)
      (global.set $g (i32.add (global.get $g) (i32.const 1)))
      (if (i32.eqz (call $reserve))
        (then
          (drop (call $suspend (i32.const 1024) (i32.const 65536)))
          (return (call $resume))))
      (global.get $g))
    (func $indirect_reader (result i32)
      (drop (table.size 0))
      (call $callee))
    (func (export "_start")
      (drop
        (block $caught (result i32)
          (try_table (catch $t $caught)
            (drop (call $indirect_reader)))
          (i32.const 0)))
      (call $exit (i32.const 0))))`
  const raw = await compileWat("sample-fork.wat", wat)
  return prepare(raw, InterruptProfile.Ordinary)
}

async function rebindReceipt(
  base: Awaited<ReturnType<typeof samplePreparedFork>>,
  bytes: Uint8Array<ArrayBuffer>,
) {
  return {
    ...base.receipt,
    output: { bytes: bytes.byteLength, sha256: await sha256Hex(bytes) },
  }
}

test("ABI 2 admission validates rewind_map, tables, tags, accessors and rejects tampering", async () => {
  const prepared = await samplePreparedFork()
  const map = extractRewindMap(prepared.bytes)
  expect(map.abiRevision).toBe(abi.abi_revision)
  expect(map.profile).toBe(MapProfile.Ordinary)
  expect(map.tagCount).toBe(1)
  expect(map.guestTables.length).toBe(1)
  expect(map.guestTables[0]?.maximum).toBeUndefined()
  expect(lazyOrdinalsOf(map).length).toBeGreaterThan(0)

  // Baseline valid module loads cleanly.
  const admitted = await compileInterruptibleOwned(prepared.bytes, InterruptProfile.Ordinary, {
    prepared: prepared.receipt,
  })
  expect(admitted).toBeInstanceOf(WebAssembly.Module)

  // Missing wafflify.rewind_map section is rejected.
  const withoutMap = stripCustomSection(prepared.bytes, abi.companion.rewind_map_section)
  expect(WebAssembly.validate(withoutMap)).toBe(true)
  await expect(
    compileInterruptibleOwned(withoutMap, InterruptProfile.Ordinary, {
      prepared: await rebindReceipt(prepared, withoutMap),
    }),
  ).rejects.toBeInstanceOf(ExecutableFormatError)

  // Duplicate wafflify.rewind_map section is rejected.
  const rawPayload = extractRawRewindMapPayload(prepared.bytes)
  const duplicated = appendSection(
    prepared.bytes,
    buildCustomSection(abi.companion.rewind_map_section, Array.from(rawPayload)),
  )
  await expect(
    compileInterruptibleOwned(duplicated, InterruptProfile.Ordinary, {
      prepared: await rebindReceipt(prepared, duplicated),
    }),
  ).rejects.toBeInstanceOf(ExecutableFormatError)

  // Truncated and trailing-byte payloads are rejected.
  expect(() => decodeRewindMap(rawPayload.subarray(0, rawPayload.byteLength - 1))).toThrow(
    ExecutableFormatError,
  )
  expect(() => decodeRewindMap(new Uint8Array([...rawPayload, 0]))).toThrow(ExecutableFormatError)

  // Wrong ABI version (1) and Uninstrumented profile (0) are rejected.
  const wrongVersion = rawPayload.slice()
  wrongVersion[0] = 1
  expect(() => decodeRewindMap(wrongVersion)).toThrow(ExecutableFormatError)

  const uninstrumented = rawPayload.slice()
  uninstrumented[1] = MapProfile.Uninstrumented
  uninstrumented[2] = MapPolicy.Countdown
  uninstrumented[3] = 0
  const uninstrumentedWasm = appendSection(
    withoutMap,
    buildCustomSection(abi.companion.rewind_map_section, Array.from(uninstrumented)),
  )
  await expect(
    compileInterruptibleOwned(uninstrumentedWasm, InterruptProfile.Ordinary, {
      prepared: await rebindReceipt(prepared, uninstrumentedWasm),
    }),
  ).rejects.toBeInstanceOf(ExecutableFormatError)

  // Mutating exported accessor, tag, or reserved table names is rejected.
  for (const name of [
    abi.exports.get_i32,
    `${abi.exports.tag_prefix}0`,
    abi.exports.copies_table,
    abi.exports.funcs_table,
    `${abi.exports.guest_table_prefix}0`,
  ]) {
    const mutated = prepared.bytes.slice()
    const pattern = encoder.encode(name)
    const offset = Buffer.from(mutated).indexOf(pattern)
    expect(offset).toBeGreaterThan(0)
    mutated[offset + pattern.length - 1] = "Z".charCodeAt(0)
    expect(WebAssembly.validate(mutated)).toBe(true)
    await expect(
      compileInterruptibleOwned(mutated, InterruptProfile.Ordinary, {
        prepared: await rebindReceipt(prepared, mutated),
      }),
    ).rejects.toBeInstanceOf(ExecutableFormatError)
  }
})

test("raw guest input exporting reserved __wafflify_* or carrying wafflify.rewind_map is refused", async () => {
  const reservedExportWat = `(module
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "__wafflify_custom"))
    (func (export "_start") (drop (call $suspend (i32.const 1024) (i32.const 65536)))))`
  const reservedExportBytes = await compileWat("reserved-export.wat", reservedExportWat)
  expect(() => prepare(reservedExportBytes, InterruptProfile.Ordinary)).toThrow(/__wafflify_/)

  const plainWat = `(module
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start") (drop (call $suspend (i32.const 1024) (i32.const 65536)))))`
  const plainBytes = await compileWat("reserved-section.wat", plainWat)
  const withSection = appendSection(
    plainBytes,
    buildCustomSection(abi.companion.rewind_map_section, [0]),
  )
  expect(() => prepare(withSection, InterruptProfile.Ordinary)).toThrow(/rewind_map/)
})

test("admission rejects fabricated maximum on an unbounded guest table", async () => {
  const prepared = await samplePreparedFork()
  const withoutMap = stripCustomSection(prepared.bytes, abi.companion.rewind_map_section)
  // Tamper the table section byte in `prepared.bytes` where table 0 has (min=2, no max):
  // Wasm table entry encoding: 0x70 (funcref), 0x00 (no max), 0x02 (min=2).
  // Re-encoding limits without changing section length isn't needed: tamper the map's guest table
  // entry to claim hasMax=1, max=2 while the actual Wasm table has no maximum.
  const payload = extractRawRewindMapPayload(prepared.bytes)
  const map = decodeRewindMap(payload)
  expect(map.guestTables).toEqual([{ tableIdx: 0, minimum: 2, maximum: undefined }])
  // Locate `[guestTablesCount=1, tableIdx=0, min=2, hasMax=0]` near the end of payload.
  const needle = Uint8Array.of(1, 0, 2, 0)
  const idx = Buffer.from(payload).indexOf(needle)
  expect(idx).toBeGreaterThan(0)
  const fabricated = new Uint8Array(payload.byteLength + 1)
  fabricated.set(payload.subarray(0, idx + 3), 0)
  fabricated[idx + 3] = 1
  fabricated[idx + 4] = 2
  fabricated.set(payload.subarray(idx + 4), idx + 5)
  const patched = appendSection(
    withoutMap,
    buildCustomSection(abi.companion.rewind_map_section, Array.from(fabricated)),
  )
  await expect(
    compileInterruptibleOwned(patched, InterruptProfile.Ordinary, {
      prepared: await rebindReceipt(prepared, patched),
    }),
  ).rejects.toBeInstanceOf(ExecutableFormatError)
})

function pushU32(out: number[], value: number): void {
  out.push(...uleb(value))
}

function pushOptU32(out: number[], value: number | undefined): void {
  if (value === undefined) {
    out.push(0)
    return
  }
  out.push(1)
  pushU32(out, value)
}

function pushOptPair(out: number[], pair: readonly [number, number] | undefined): void {
  if (!pair) return
  pushU32(out, pair[0])
  pushU32(out, pair[1])
}

function encodeMapHeader(out: number[], map: RewindMap): void {
  pushU32(out, map.abiRevision)
  out.push(map.profile, map.policy)
  pushU32(out, map.interval)
  pushU32(out, map.totalFunctions)
  pushU32(out, map.importedFunctions)
  const holeFlags =
    (map.fatalFidx !== undefined ? 1 : 0) |
    (map.rawWaitFidxs !== undefined ? 2 : 0) |
    (map.startFidx !== undefined ? 4 : 0) |
    (map.startWrapperFidx !== undefined ? 8 : 0)
  out.push(holeFlags)
  if (map.fatalFidx !== undefined) pushU32(out, map.fatalFidx)
  pushOptPair(out, map.rawWaitFidxs)
  if (map.startFidx !== undefined) pushU32(out, map.startFidx)
  if (map.startWrapperFidx !== undefined) pushU32(out, map.startWrapperFidx)
}

function encodeMapGlobalsAndFunctions(out: number[], map: RewindMap): void {
  for (const g of [
    map.modeGlobal,
    map.topGlobal,
    map.chunkGlobal,
    map.limitGlobal,
    map.startedGlobal,
    map.arenaGlobal,
    map.abiGlobal,
  ])
    pushU32(out, g)
  pushOptU32(out, map.countdownGlobal)
  pushU32(out, map.globalsPayloadBytes)
  pushU32(out, map.savedGlobals.length)
  for (const saved of map.savedGlobals) {
    pushU32(out, saved.index)
    out.push(saved.valType)
  }
  for (let slot = 0; slot < map.accessors.length; slot++) {
    const group = map.accessors[slot]!
    pushU32(out, group.getGlobals.length)
    if (group.getGlobals.length > 0) {
      pushU32(out, group.getFidx!)
      if (slot === 4) pushU32(out, group.getHiFidx!)
      for (const g of group.getGlobals) pushU32(out, g)
    }
    pushU32(out, group.setGlobals.length)
    if (group.setGlobals.length > 0) {
      pushU32(out, group.setFidx!)
      for (const g of group.setGlobals) pushU32(out, g)
    }
  }
  for (const f of [
    map.leafFidx,
    map.rootWrapperFidx,
    map.rewindFidx,
    map.growFidx,
    map.popChunkFidx,
  ])
    pushU32(out, f)
  const optFlags =
    (map.recordHelpers !== undefined ? 1 : 0) |
    (map.threadRoots !== undefined ? 2 : 0) |
    (map.waitWrappers !== undefined ? 4 : 0)
  out.push(optFlags)
  pushOptPair(out, map.recordHelpers)
  pushOptPair(out, map.threadRoots)
  pushOptPair(out, map.waitWrappers)
}

function encodeMapTablesAndClosures(out: number[], map: RewindMap): void {
  pushU32(out, map.copiesTableIdx)
  pushU32(out, map.funcsTableIdx)
  pushU32(out, map.guestTables.length)
  for (const guest of map.guestTables) {
    pushU32(out, guest.tableIdx)
    pushU32(out, guest.minimum)
    pushOptU32(out, guest.maximum)
  }
  pushU32(out, map.tagCount)
  pushU32(out, map.layouts.length)
  for (const layout of map.layouts) {
    pushU32(out, layout.saveFidx)
    pushU32(out, layout.restoreFidx)
    pushU32(out, layout.recordBytes)
    pushU32(out, layout.types.length)
    for (const ty of layout.types) out.push(ty)
  }
  pushU32(out, map.closures.length)
  for (const entry of map.closures) {
    pushU32(out, entry.finalFuncIdx)
    const flags =
      (entry.kind.kind === ClosureKind.Lazy ? 1 : 0) |
      (entry.kind.kind === ClosureKind.Eager ? 2 : 0) |
      (entry.compact ? 4 : 0) |
      (entry.allLive ? 8 : 0)
    out.push(flags)
    pushU32(out, entry.origLocalCount)
    pushU32(out, entry.siteCount)
    if (entry.kind.kind === ClosureKind.Eager) pushU32(out, entry.kind.copyFidx)
    for (const layoutId of entry.siteLayouts) pushU32(out, layoutId)
  }
}

function encodeRewindMap(map: RewindMap): number[] {
  const out: number[] = []
  encodeMapHeader(out, map)
  encodeMapGlobalsAndFunctions(out, map)
  encodeMapTablesAndClosures(out, map)
  return out
}

function replaceRewindMap(wasm: Uint8Array, map: RewindMap): Uint8Array<ArrayBuffer> {
  const withoutMap = stripCustomSection(wasm, abi.companion.rewind_map_section)
  return appendSection(
    withoutMap,
    buildCustomSection(abi.companion.rewind_map_section, encodeRewindMap(map)),
  )
}

test("idle sleep preflight and both saved counters belong to the same ABI 2 image", async () => {
  const source = await compileWat(
    "sleep",
    `(module
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (import "runtime_proc" "sleep_reserve" (func $reserve (param i32 i32) (result i32)))
    (import "runtime_proc" "sleep_resume" (func $resume (result i32)))
    (memory (export "memory") 2)
    (func (export "_start")
      (if (i32.eqz (call $reserve (i32.const 1024) (i32.const 65536)))
        (then
          (drop (call $suspend (i32.const 1024) (i32.const 65536)))
          (drop (call $resume))))))`,
  )
  const prepared = prepare(source, InterruptProfile.Ordinary)
  const map = extractRewindMap(prepared.bytes)
  const admitted = await compileInterruptibleOwned(prepared.bytes, InterruptProfile.Ordinary, {
    prepared: prepared.receipt,
  })
  expect(
    WebAssembly.Module.exports(admitted).some((entry) => entry.name === PREPARE_SLEEP_EXPORT),
  ).toBe(true)
  const last = map.savedGlobals.at(-1)!
  expect(last.index).toBe(map.abiGlobal + 2)
  // Another mutable i32 would pass the generic saved-global validation.
  const tampered = replaceRewindMap(prepared.bytes, {
    ...map,
    savedGlobals: map.savedGlobals.slice(0, -1).concat({ ...last, index: map.countdownGlobal! }),
  })
  const receipt = await rebindReceipt(prepared, tampered)
  await expect(
    compileInterruptibleOwned(tampered, InterruptProfile.Ordinary, {
      prepared: receipt,
    }),
  ).rejects.toThrow("inconsistent sleep capture counters")
})

test("admission rejects mismatched root, rewind, thread-root, and global rewind_map bindings", async () => {
  const wat = `(module
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
    (import "runtime_proc" "fork_resume" (func $resume (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 2)
    (global $const_i32 i32 (i32.const 7))
    (global $mut_i32 (mut i32) (i32.const 1))
    (global $mut_i64 (mut i64) (i64.const 2))
    (func $callee (result i32)
      (global.set $mut_i32 (i32.add (global.get $mut_i32) (global.get $const_i32)))
      (global.set $mut_i64 (i64.add (global.get $mut_i64) (i64.const 1)))
      (if (i32.eqz (call $reserve))
        (then
          (drop (call $suspend (i32.const 1024) (i32.const 65536)))
          (return (call $resume))))
      (global.get $mut_i32))
    (func (export "_start")
      (drop (call $callee))
      (call $exit (i32.const 0))))`
  const prepared = prepare(await compileWat("binding-checks.wat", wat), InterruptProfile.Ordinary)
  const baseMap = extractRewindMap(prepared.bytes)
  // Sanity: round-tripped map admits cleanly.
  const roundTripped = replaceRewindMap(prepared.bytes, baseMap)
  expect(
    await compileInterruptibleOwned(roundTripped, InterruptProfile.Ordinary, {
      prepared: await rebindReceipt(prepared, roundTripped),
    }),
  ).toBeInstanceOf(WebAssembly.Module)

  const mutations: Array<readonly [string, RewindMap]> = [
    ["mismatched rootWrapperFidx", { ...baseMap, rootWrapperFidx: baseMap.rewindFidx }],
    ["mismatched rewindFidx", { ...baseMap, rewindFidx: baseMap.rootWrapperFidx }],
    ["out-of-bounds modeGlobal", { ...baseMap, modeGlobal: 999 }],
    ["immutable modeGlobal", { ...baseMap, modeGlobal: 0 }],
    ["wrong-type topGlobal", { ...baseMap, topGlobal: 2 }],
    ["duplicate pass global", { ...baseMap, topGlobal: baseMap.modeGlobal }],
    [
      "immutable savedGlobal",
      {
        ...baseMap,
        savedGlobals: [{ index: 0, valType: WasmValType.I32 }, ...baseMap.savedGlobals.slice(1)],
      },
    ],
    [
      "wrong-type savedGlobal",
      {
        ...baseMap,
        savedGlobals: [{ index: 2, valType: WasmValType.I32 }, ...baseMap.savedGlobals.slice(1)],
      },
    ],
    [
      "wrong-type accessor getter global",
      {
        ...baseMap,
        accessors: [
          { ...baseMap.accessors[0], getGlobals: [2] },
          baseMap.accessors[1],
          baseMap.accessors[2],
          baseMap.accessors[3],
          baseMap.accessors[4],
        ],
      },
    ],
    [
      "immutable accessor setter global",
      {
        ...baseMap,
        accessors: [
          { ...baseMap.accessors[0], setGlobals: [0] },
          baseMap.accessors[1],
          baseMap.accessors[2],
          baseMap.accessors[3],
          baseMap.accessors[4],
        ],
      },
    ],
    [
      "wrong-type accessor setter global",
      {
        ...baseMap,
        accessors: [
          { ...baseMap.accessors[0], setGlobals: [2] },
          baseMap.accessors[1],
          baseMap.accessors[2],
          baseMap.accessors[3],
          baseMap.accessors[4],
        ],
      },
    ],
  ]

  for (const [label, mutated] of mutations) {
    const bytes = replaceRewindMap(prepared.bytes, mutated)
    await expect(
      compileInterruptibleOwned(bytes, InterruptProfile.Ordinary, {
        prepared: await rebindReceipt(prepared, bytes),
      }),
      label,
    ).rejects.toBeInstanceOf(ExecutableFormatError)
  }

  // Threaded module with swapped threadRoots must be rejected.
  const threaded = prepare(await threadedForkSource(), InterruptProfile.Supervised)
  const threadedMap = extractRewindMap(threaded.bytes)
  const [startRoot, rewindRoot] = threadedMap.threadRoots!
  const swappedBytes = replaceRewindMap(threaded.bytes, {
    ...threadedMap,
    threadRoots: [rewindRoot, startRoot],
  })
  await expect(
    compileInterruptibleOwned(swappedBytes, InterruptProfile.Supervised, {
      prepared: await rebindReceipt(threaded, swappedBytes),
    }),
  ).rejects.toBeInstanceOf(ExecutableFormatError)
})

function syntheticMap(globalsPayloadBytes: number): RewindMap {
  const emptyAccessor = {
    getFidx: undefined,
    getHiFidx: undefined,
    getGlobals: [],
    setFidx: undefined,
    setGlobals: [],
  }
  return {
    abiRevision: abi.abi_revision,
    profile: MapProfile.Ordinary,
    policy: MapPolicy.Countdown,
    interval: 1,
    totalFunctions: 10,
    importedFunctions: 2,
    fatalFidx: 0,
    rawWaitFidxs: undefined,
    startFidx: undefined,
    startWrapperFidx: undefined,
    modeGlobal: 0,
    topGlobal: 1,
    chunkGlobal: 2,
    limitGlobal: 3,
    startedGlobal: 4,
    arenaGlobal: 5,
    abiGlobal: 6,
    countdownGlobal: 7,
    globalsPayloadBytes,
    savedGlobals: [],
    accessors: [emptyAccessor, emptyAccessor, emptyAccessor, emptyAccessor, emptyAccessor],
    leafFidx: 2,
    rootWrapperFidx: 3,
    rewindFidx: 4,
    growFidx: 5,
    popChunkFidx: 6,
    recordHelpers: undefined,
    threadRoots: undefined,
    waitWrappers: undefined,
    copiesTableIdx: 0,
    funcsTableIdx: 1,
    guestTables: [],
    tagCount: 0,
    layouts: [
      // Layout 0: 8-byte trailer + 8-byte payload = 16 bytes
      { saveFidx: 7, restoreFidx: 8, recordBytes: 16, types: [0x7f, 0x7f] },
      // Layout 1: 8-byte trailer only = 8 bytes
      { saveFidx: 7, restoreFidx: 8, recordBytes: 8, types: [] },
    ],
    closures: [
      // Ordinal 0: Eager (2 sites)
      {
        finalFuncIdx: 2,
        kind: { kind: ClosureKind.Eager, copyFidx: 9 },
        compact: false,
        allLive: false,
        origLocalCount: 0,
        siteCount: 2,
        siteLayouts: [0, 1],
      },
      // Ordinal 1: Lazy (compact, 2 sites -> layout 0)
      {
        finalFuncIdx: 3,
        kind: { kind: ClosureKind.Lazy },
        compact: true,
        allLive: false,
        origLocalCount: 2,
        siteCount: 2,
        siteLayouts: [0],
      },
      // Ordinal 2: Lazy (1 site -> layout 1)
      {
        finalFuncIdx: 4,
        kind: { kind: ClosureKind.Lazy },
        compact: false,
        allLive: false,
        origLocalCount: 0,
        siteCount: 1,
        siteLayouts: [1],
      },
    ],
  }
}

function writeU32s(view: DataView, offset: number, values: readonly number[]): void {
  for (let i = 0; i < values.length; i++) view.setUint32(offset + i * 4, values[i]!, true)
}

function buildSyntheticTwoChunkArena(secondChunk: number) {
  const map = syntheticMap(8)
  const mem = new ArrayBuffer(65536)
  const view = new DataView(mem)
  const arena = 1024
  const firstChunk = arena + abi.header.bytes // 1056
  // First chunk holds header (16) + one 16-byte record (ordinal 1, site 0) = exact fill (32 bytes)!
  const firstCap = 32
  const secondCap = 64
  // Second chunk holds header (16) + eager frame (8 B, ord 0 site 1) + lazy frame (8 B, ord 2 site 0)
  // + globals image (8 B payload + 8 B trailer = 16 B) => top = secondChunk + 48.
  const top = secondChunk + 16 + 8 + 8 + 16
  writeU32s(view, arena, [
    abi.arena_magic,
    abi.abi_revision,
    1,
    firstChunk,
    firstCap,
    top,
    secondChunk,
    0,
  ])
  // First chunk: previous_base=0, previous_top=0, capacity=32, flags=0; record at +16 (payload 8B + trailer [site=0, ord=1])
  writeU32s(view, firstChunk, [0, 0, firstCap, 0, 11, 22, 0, 1])
  // Second chunk: exact fill previous_top === firstChunk + firstCap (1088)
  writeU32s(view, secondChunk, [
    firstChunk,
    firstChunk + firstCap,
    secondCap,
    0,
    // eager frame (8 B): [site=1, ord=0]
    1,
    0,
    // lazy frame (8 B): [site=0, ord=2]
    0,
    2,
    // globals image (16 B): 8 B payload + [payloadBytes=8, GLOBALS_IMAGE_MARKER]
    0xaa,
    0xbb,
    8,
    abi.record.globals_image_marker,
  ])
  return { map, mem, arena, firstChunk, secondChunk, top }
}

test("walkArena handles exact chunk fills, mixed eager/lazy frames, and rejects corruptions", () => {
  const { map, mem, arena, firstChunk, secondChunk, top } = buildSyntheticTwoChunkArena(2048)

  const walked = walkArena(mem, arena, map)
  expect(walked.chunksVisited).toBe(2)
  expect(walked.frames).toEqual([
    { ordinal: 2, siteId: 0 },
    { ordinal: 0, siteId: 1 },
    { ordinal: 1, siteId: 0 },
  ])
  expect(walked.lazyOrdinals).toEqual([1, 2])

  // Corruptions must throw ArenaWalkError.
  const corrupt = (mutate: (v: DataView) => void) => {
    const copy = mem.slice(0)
    mutate(new DataView(copy))
    expect(() => walkArena(copy, arena, map)).toThrow(ArenaWalkError)
  }

  // 1. Bad magic
  corrupt((v) => v.setUint32(arena, 0xdeadbeef, true))
  // 2. Wrong ABI revision
  corrupt((v) => v.setUint32(arena + abi.header.abi_revision, 1, true))
  // 3. Zero generation
  corrupt((v) => v.setUint32(arena + abi.header.generation, 0, true))
  // 4. Bad globals marker
  corrupt((v) => v.setUint32(top - 4, 0x1234, true))
  // 5. Cycle in chunk chain (second chunk points to itself)
  corrupt((v) => v.setUint32(secondChunk + abi.chunk.previous_base, secondChunk, true))
  // 6. Misaligned grown chunk
  corrupt((v) => v.setUint32(secondChunk + abi.chunk.previous_base, firstChunk + 4, true))
  // 7. Out-of-range ordinal
  corrupt((v) => v.setUint32(secondChunk + 28, 99, true))
  // 8. Out-of-range site
  corrupt((v) => v.setUint32(secondChunk + 24, 99, true))
  // 9. Underflowing frame record (make first chunk hold only 8 bytes after header for a 16-byte record)
  corrupt((v) => {
    v.setUint32(firstChunk + abi.chunk.capacity, 24, true)
    v.setUint32(arena + abi.header.first_chunk_capacity, 24, true)
    v.setUint32(secondChunk + abi.chunk.previous_top, firstChunk + 24, true)
    v.setUint32(firstChunk + 16, 0, true)
    v.setUint32(firstChunk + 20, 1, true)
  })
  expect(MAX_WALK_CHUNKS).toBeGreaterThan(0)
  expect(MAX_WALK_FRAMES).toBeGreaterThan(0)
  expect(WasmImportKind.Table).toBe(1)
})

test("walkSparseArena matches walkArena across sparse non-zero pages and rejects malformed snapshots", () => {
  const pageBytes = 4096
  // Place the grown chunk on page 4 so pages 1..3 remain omitted in the sparse snapshot.
  const { map, mem: dense, arena } = buildSyntheticTwoChunkArena(4 * pageBytes)
  const totalBytes = dense.byteLength
  const denseBytes = new Uint8Array(dense)
  const sparseData = new ArrayBuffer(2 * pageBytes)
  const sparseBytes = new Uint8Array(sparseData)
  sparseBytes.set(denseBytes.subarray(0, pageBytes), 0)
  sparseBytes.set(denseBytes.subarray(4 * pageBytes, 5 * pageBytes), pageBytes)
  const snapshot = {
    totalBytes,
    pageBytes,
    indices: new Uint32Array([0, 4]),
    data: sparseData,
  }

  const expected = walkArena(dense, arena, map)
  expect(walkSparseArena(snapshot, arena, map)).toEqual(expected)
  // Omitted trailing pages can extend the memory to the full wasm32 address space.
  const fullBytes = WASM32_MAX_PAGES * PAGE_BYTES
  expect(walkSparseArena({ ...snapshot, totalBytes: fullBytes }, arena, map)).toEqual(expected)
  expect(() =>
    walkSparseArena({ ...snapshot, totalBytes: fullBytes + pageBytes }, arena, map),
  ).toThrow("invalid sparse snapshot totalBytes")
  expect(() =>
    walkSparseArena({ ...snapshot, indices: new Uint32Array([4, 0]) }, arena, map),
  ).toThrow(ArenaWalkError)
  expect(() =>
    walkSparseArena({ ...snapshot, data: new ArrayBuffer(pageBytes) }, arena, map),
  ).toThrow(ArenaWalkError)
  expect(() => walkSparseArena({ ...snapshot, totalBytes: totalBytes + 4 }, arena, map)).toThrow(
    ArenaWalkError,
  )
})
