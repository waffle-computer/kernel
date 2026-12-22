// Grows a real module to a target size by appending copies of its own function bodies. Copies
// keep their callees and types, and one declarative element segment makes every copy a
// referenced function, so admission, instrumentation and compilation see real code at the
// target size. Only sections the copies touch are re-encoded; every other byte is kept.
import { readFileSync } from "node:fs"
import {
  WASM_FUNC_TYPE,
  WASM_MEMORY_NAME,
  WasmDataSegment,
  WasmElemSegment,
  WasmImportKind,
  WasmOp,
  WasmSection,
} from "../../memory/wasm-format.js"
import { i32Const } from "./n1-wasm-programs.js"

const PREAMBLE_BYTES = 8
const LEB_PAYLOAD = 0x7f
const LEB_CONTINUES = 0x80
const LEB_PAYLOAD_BITS = 7
const FUNCREF_ELEMENT_KIND = 0
/** Sections that must follow the element section. */
const AFTER_ELEMENTS: ReadonlySet<number> = new Set([
  WasmSection.DataCount,
  WasmSection.Code,
  WasmSection.Data,
])
/** Sections that must follow the memory section. */
const AFTER_MEMORY: ReadonlySet<number> = new Set([
  WasmSection.Tag,
  WasmSection.Global,
  WasmSection.Export,
  WasmSection.Start,
  WasmSection.Element,
  WasmSection.DataCount,
  WasmSection.Code,
  WasmSection.Data,
])
const COMMAND_ENTRY = "_start"
/** A command's memory: room for the library's data and stack. */
const COMMAND_MEMORY_PAGES = { initial: 32, maximum: 256 } as const
const encoder = new TextEncoder()

interface Section {
  readonly id: number
  readonly payload: Uint8Array
}

class Cursor {
  offset = 0
  readonly bytes: Uint8Array
  constructor(bytes: Uint8Array, offset = 0) {
    this.bytes = bytes
    this.offset = offset
  }
  get done(): boolean {
    return this.offset === this.bytes.length
  }
  byte(): number {
    const value = this.bytes[this.offset++]
    if (value === undefined) throw new RangeError("Truncated WebAssembly module")
    return value
  }
  leb(): number {
    let value = 0
    for (let shift = 0; ; shift += LEB_PAYLOAD_BITS) {
      const byte = this.byte()
      value += (byte & LEB_PAYLOAD) * 2 ** shift
      if (!(byte & LEB_CONTINUES)) return value
    }
  }
  take(length: number): Uint8Array {
    if (length > this.bytes.length - this.offset)
      throw new RangeError("Truncated WebAssembly module")
    const start = this.offset
    this.offset += length
    return this.bytes.subarray(start, this.offset)
  }
  rest(): Uint8Array {
    return this.take(this.bytes.length - this.offset)
  }
}

function uleb(value: number): number[] {
  const out: number[] = []
  let remaining = value
  do {
    const byte = remaining % (LEB_PAYLOAD + 1)
    remaining = Math.floor(remaining / (LEB_PAYLOAD + 1))
    out.push(remaining ? byte | LEB_CONTINUES : byte)
  } while (remaining)
  return out
}

function sections(source: Uint8Array): Section[] {
  const cursor = new Cursor(source, PREAMBLE_BYTES)
  const result: Section[] = []
  while (!cursor.done) {
    const id = cursor.byte()
    result.push({ id, payload: cursor.take(cursor.leb()) })
  }
  return result
}

/** The module's imports, as the engine reads them. */
function moduleImports(source: Uint8Array<ArrayBuffer>): WebAssembly.ModuleImportDescriptor[] {
  return WebAssembly.Module.imports(new WebAssembly.Module(source))
}

function importedFunctions(source: Uint8Array<ArrayBuffer>): number {
  return moduleImports(source).filter((entry) => entry.kind === "function").length
}

/** Each entry with its own encoding, so a copy reuses the bytes unchanged. */
function entries(payload: Uint8Array, sized: boolean): Uint8Array[] {
  const cursor = new Cursor(payload)
  return Array.from({ length: cursor.leb() }, () => {
    const start = cursor.offset
    if (sized) cursor.take(cursor.leb())
    else cursor.leb()
    return cursor.bytes.subarray(start, cursor.offset)
  })
}

function encode(id: number, parts: readonly (Uint8Array | readonly number[])[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0)
  const header = [id].concat(uleb(length))
  const out = new Uint8Array(header.length + length)
  out.set(header)
  let offset = header.length
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function vector(count: number, items: readonly Uint8Array[]): (Uint8Array | number[])[] {
  return [uleb(count) as Uint8Array | number[]].concat(items)
}

function declarative(first: number, count: number): Uint8Array {
  const indices = Array.from({ length: count }, (_, index) => uleb(first + index)).flat()
  return Uint8Array.from(
    [WasmElemSegment.DeclarativeFuncs, FUNCREF_ELEMENT_KIND].concat(uleb(count), indices),
  )
}

function elementSection(existing: Section | undefined, segment: Uint8Array): Uint8Array {
  if (!existing) return encode(WasmSection.Element, vector(1, [segment]))
  const cursor = new Cursor(existing.payload)
  const count = cursor.leb()
  return encode(WasmSection.Element, vector(count + 1, [cursor.rest(), segment]))
}

/** The copies that fill the target: whole passes over the bodies, then a prefix of them. */
function copies(bodies: readonly Uint8Array[], extraBytes: number): number[] {
  const order: number[] = []
  let added = 0
  for (let index = 0; added < extraBytes; index = (index + 1) % bodies.length) {
    order.push(index)
    added += bodies[index]!.length
  }
  return order
}

/** A valid module of at least `targetBytes` whose added code is copies of `source`'s own bodies. */
export function scaleWasmModule(
  source: Uint8Array<ArrayBuffer>,
  targetBytes: number,
): Uint8Array<ArrayBuffer> {
  const parsed = sections(source)
  const find = (id: number) => parsed.find((section) => section.id === id)
  const functions = find(WasmSection.Function)
  const code = find(WasmSection.Code)
  if (!functions || !code) throw new RangeError("The module defines no functions to copy")
  const types = entries(functions.payload, false)
  const bodies = entries(code.payload, true)
  const order = copies(bodies, targetBytes - source.length)
  const first = importedFunctions(source) + bodies.length
  const total = bodies.length + order.length
  const elements = elementSection(find(WasmSection.Element), declarative(first, order.length))
  const out: Uint8Array[] = [source.subarray(0, PREAMBLE_BYTES)]
  let placed = false
  for (const section of parsed) {
    if (section.id === WasmSection.Element) continue
    if (!placed && AFTER_ELEMENTS.has(section.id)) {
      out.push(elements)
      placed = true
    }
    if (section.id === WasmSection.Function)
      out.push(encode(section.id, vector(total, types.concat(order.map((index) => types[index]!)))))
    else if (section.id === WasmSection.Code)
      out.push(
        encode(section.id, vector(total, bodies.concat(order.map((index) => bodies[index]!)))),
      )
    else out.push(encode(section.id, [section.payload]))
  }
  return join(out)
}

function join(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

function name(text: string): number[] {
  const bytes = Array.from(encoder.encode(text))
  return uleb(bytes.length).concat(bytes)
}

function appended(section: Section, extra: readonly number[]): Uint8Array {
  const cursor = new Cursor(section.payload)
  const count = cursor.leb()
  return encode(section.id, vector(count + 1, [cursor.rest(), Uint8Array.from(extra)]))
}

function commandExports(section: Section, start: number): Uint8Array {
  const cursor = new Cursor(section.payload)
  const count = cursor.leb()
  const memory = name(WASM_MEMORY_NAME).concat([WasmImportKind.Memory, 0])
  const entry = name(COMMAND_ENTRY).concat([WasmImportKind.Function], uleb(start))
  return encode(
    section.id,
    vector(count + 2, [cursor.rest(), Uint8Array.from(memory), Uint8Array.from(entry)]),
  )
}

/**
 * A runnable command made from a library that imports only its memory: the memory is defined
 * and exported instead, and an appended `_start` returns at once. Every existing index is kept.
 */
function wasmCommand(library: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const parsed = sections(library)
  const find = (id: number) => parsed.find((section) => section.id === id)
  const imports = find(WasmSection.Import)
  const types = find(WasmSection.Type)
  const functions = find(WasmSection.Function)
  const exports = find(WasmSection.Export)
  if (!imports || !types || !functions || !exports || find(WasmSection.Memory))
    throw new RangeError("Expected a library that imports its only memory")
  const imported = moduleImports(library)
  if (imported.length !== 1 || imported[0]!.kind !== "memory")
    throw new RangeError("Expected the memory to be the library's only import")
  const typeIndex = new Cursor(types.payload).leb()
  const startIndex = new Cursor(functions.payload).leb()
  const memory = [1, 1].concat(
    uleb(COMMAND_MEMORY_PAGES.initial),
    uleb(COMMAND_MEMORY_PAGES.maximum),
  )
  const out: Uint8Array[] = [library.subarray(0, PREAMBLE_BYTES)]
  let placed = false
  for (const section of parsed) {
    if (!placed && AFTER_MEMORY.has(section.id)) {
      out.push(encode(WasmSection.Memory, [memory]))
      placed = true
    }
    if (section.id === WasmSection.Import) continue
    if (section.id === WasmSection.Type) out.push(appended(section, [WASM_FUNC_TYPE, 0, 0]))
    else if (section.id === WasmSection.Function) out.push(appended(section, uleb(typeIndex)))
    else if (section.id === WasmSection.Code) out.push(appended(section, [2, 0, WasmOp.End]))
    else if (section.id === WasmSection.Export) out.push(commandExports(section, startIndex))
    else out.push(encode(section.id, [section.payload]))
  }
  return join(out)
}

/**
 * The module with a data section of one active segment per entry of `segmentBytes`, placed back
 * to back from address 0. The module must have no data section and end with its code section.
 */
export function withDataSegments(
  module: Uint8Array,
  segmentBytes: readonly number[],
): Uint8Array<ArrayBuffer> {
  let address = 0
  const segments = segmentBytes.map((length) => {
    const flags: number[] = [WasmDataSegment.Active]
    const header = flags.concat(i32Const(address), [WasmOp.End], uleb(length))
    address += length
    const segment = new Uint8Array(header.length + length)
    segment.set(header)
    return segment
  })
  return join([module, encode(WasmSection.Data, vector(segments.length, segments))])
}

/** The size every large-module test reaches: over 100 MB of real code. */
export const LARGE_MODULE_BYTES = 110_000_000

/** A runnable command of at least `targetBytes`, scaled from the packaged tool's own code. */
export function largeCommand(targetBytes = LARGE_MODULE_BYTES): Uint8Array<ArrayBuffer> {
  const library = new Uint8Array(
    readFileSync(new URL("../../interrupt/wafflify-prepare.wasm", import.meta.url)),
  )
  return scaleWasmModule(wasmCommand(library), targetBytes)
}

/**
 * A small runnable command made as large by one custom section. The filesystem, admission and the
 * store handle every byte of it, but the engine compiles little code, so it takes a fraction of the
 * memory `largeCommand` takes to run.
 */
export function paddedCommand(targetBytes = LARGE_MODULE_BYTES): Uint8Array<ArrayBuffer> {
  const command = largeCommand(1)
  const padding = encode(WasmSection.Custom, [name("padding"), new Uint8Array(targetBytes)])
  return join([command, padding])
}
