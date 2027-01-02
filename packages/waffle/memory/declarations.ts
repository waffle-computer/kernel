import {
  WASM_MEMORY_NAME,
  WasmCustomSection,
  WasmImportKind,
  WasmImportModule,
  WasmValType,
  WasiThreads,
  WasmSection,
} from "./wasm-format.ts"
import { decodeWasmLimits, type WasmLimits } from "./limits.ts"
import { pages, type WasmPages } from "./platform.js"
import { admittedMaximumPages, SHARED_MEMORY_MAX_PAGES } from "./shared-memory-limits.ts"
import { SharedMemoryAdmissionError, SharedMemoryRefusalKind } from "./shared-memory-refusal.js"

export { decodeWasmLimits, type WasmLimits }
export type MemoryDeclaration =
  | {
      readonly kind: "private"
      readonly initialPages: WasmPages
      readonly maximumPages: WasmPages
      readonly origin: "defined" | "imported"
    }
  | {
      readonly kind: "shared"
      readonly initialPages: WasmPages
      readonly maximumPages: WasmPages
      readonly origin: "defined" | "imported"
    }
// Explicit fields, not parameter properties: repository tools load this module under Node's
// type stripping (tools/runtime-source.ts).
class Reader {
  position = 0
  readonly data: Uint8Array
  constructor(data: Uint8Array) {
    this.data = data
  }
  byte(): number {
    const value = this.data[this.position++]
    if (value === undefined) throw new WebAssembly.CompileError("Truncated memory declaration")
    return value
  }
  u32(): number {
    let result = 0
    for (let index = 0; index < 5; index++) {
      const byte = this.byte()
      if (index === 4 && byte > 15) throw new WebAssembly.CompileError("Invalid u32 declaration")
      result += (byte & 127) * 2 ** (7 * index)
      if (!(byte & 128)) return result
    }
    throw new WebAssembly.CompileError("Invalid u32 declaration")
  }
  take(length: number): Uint8Array {
    if (length > this.data.length - this.position)
      throw new WebAssembly.CompileError("Truncated declaration section")
    const value = this.data.subarray(this.position, this.position + length)
    this.position += length
    return value
  }
  name(): void {
    this.take(this.u32())
  }
}
function limits(reader: Reader, memory: boolean): WasmLimits {
  const value = decodeWasmLimits(
    () => reader.u32(),
    (flags) => {
      if (flags & 4)
        throw new SharedMemoryAdmissionError({
          kind: SharedMemoryRefusalKind.CONFIGURATION,
          configuration: "memory64-module",
        })
      if (flags & ~3) throw new WebAssembly.CompileError("Unknown memory limits")
    },
  )
  if (memory && value.shared && value.maximum === undefined)
    throw new WebAssembly.CompileError("Shared memory requires maximum")
  return value
}
function memory(reader: Reader, origin: MemoryDeclaration["origin"]): MemoryDeclaration {
  const value = limits(reader, true)
  return value.shared
    ? Object.freeze({
        kind: "shared",
        initialPages: pages(value.initial),
        maximumPages: pages(value.maximum ?? 65_536),
        origin,
      })
    : Object.freeze({
        kind: "private",
        initialPages: pages(value.initial),
        maximumPages: pages(value.maximum ?? 65_536),
        origin,
      })
}
function imported(reader: Reader, result: MemoryDeclaration[]): void {
  reader.name()
  reader.name()
  descriptor(reader, reader.byte(), result)
}
function descriptor(reader: Reader, kind: number, result?: MemoryDeclaration[]): void {
  switch (kind) {
    case WasmImportKind.Function:
      reader.u32()
      return
    case WasmImportKind.Table:
      skipValueType(reader)
      limits(reader, false)
      return
    case WasmImportKind.Memory:
      if (result) result.push(memory(reader, "imported"))
      else limits(reader, true)
      return
    case WasmImportKind.Global:
      skipValueType(reader)
      reader.byte()
      return
    case WasmImportKind.Tag:
      reader.byte()
      reader.u32()
      return
    default:
      throw new WebAssembly.CompileError("Unsupported import declaration")
  }
}
function skipValueType(reader: Reader): void {
  const type = reader.byte()
  if (type === WasmValType.Ref || type === WasmValType.RefNull) reader.u32()
}

const PREAMBLE_BYTES = 8
/** A section id and at most five bytes for its u32 length. */
const SECTION_HEADER_BYTES = 6

/**
 * Shows `check` each function import before compilation, for which a prefix of the file can do. Answers 0 when it has seen all
 * of them, or how many bytes of the file that needs, including the prefix. Throws for a section that is broken.
 */
export function checkImportSection(
  prefix: Uint8Array,
  size: number,
  check: (module: string, name: string) => void,
): number {
  const reader = new Reader(prefix)
  reader.take(PREAMBLE_BYTES)
  while (reader.position < size) {
    const next = reader.position + SECTION_HEADER_BYTES
    if (next > prefix.length && prefix.length < size) return Math.min(next, size)
    const id = reader.byte()
    if (id > WasmSection.Import) return 0
    const length = reader.u32()
    const end = reader.position + length
    if (end > size) throw new WebAssembly.CompileError("Truncated declaration section")
    if (id === WasmSection.Import) {
      if (end > prefix.length) return end
      // Some browsers cannot decode names from a shared system image. Copy just the import section once.
      const imports = reader.take(length)
      const local = imports.buffer instanceof ArrayBuffer ? imports : new Uint8Array(imports)
      checkEach(new Reader(local), check)
      return 0
    }
    reader.position = end
  }
  return 0
}
function checkEach(reader: Reader, check: (module: string, name: string) => void): void {
  for (let remaining = reader.u32(); remaining > 0; remaining--) {
    const module = text(reader)
    const name = text(reader)
    const kind = reader.byte()
    if (kind === WasmImportKind.Function) check(module, name)
    descriptor(reader, kind)
  }
  if (reader.position !== reader.data.length)
    throw new WebAssembly.CompileError("Trailing import declaration bytes")
}

export function parseModuleMemory(data: Uint8Array): readonly MemoryDeclaration[] {
  const reader = new Reader(data)
  const header = reader.take(PREAMBLE_BYTES)
  if (
    header[0] !== 0 ||
    header[1] !== 97 ||
    header[2] !== 115 ||
    header[3] !== 109 ||
    header[4] !== 1
  )
    throw new WebAssembly.CompileError("Invalid wasm header")
  const result: MemoryDeclaration[] = []
  while (reader.position < data.length) {
    const section = reader.byte()
    const body = new Reader(reader.take(reader.u32()))
    if (section !== 2 && section !== 5) continue
    const count = body.u32()
    for (let index = 0; index < count; index++) {
      if (section === 2) imported(body, result)
      else result.push(memory(body, "defined"))
    }
    if (body.position !== body.data.length)
      throw new WebAssembly.CompileError("Trailing memory declaration bytes")
  }
  return Object.freeze(result)
}
const declarations = new WeakMap<WebAssembly.Module, readonly MemoryDeclaration[]>()
export function declareModuleMemory(module: WebAssembly.Module, data: Uint8Array): void {
  recordModuleMemory(module, parseModuleMemory(data))
}
/** Internal preparation path: byte validation already produced these immutable declarations. */
export function recordModuleMemory(
  module: WebAssembly.Module,
  parsed: readonly MemoryDeclaration[],
): void {
  declarations.set(module, parsed)
}
export function moduleMemoryDeclarations(
  module: WebAssembly.Module,
): readonly MemoryDeclaration[] | undefined {
  return declarations.get(module)
}

export interface InitializerGuard {
  readonly address: number
  readonly complete: number
}

export interface ThreadModuleDeclaration {
  readonly initializerGuard?: InitializerGuard
  readonly initialPages: WasmPages
  readonly actualMaximumPages: WasmPages
  readonly sourceMaximumPages: WasmPages
}
export interface SharedMemoryModuleDeclaration extends ThreadModuleDeclaration {
  readonly threaded: boolean
}
const threadDeclarations = new WeakMap<WebAssembly.Module, ThreadModuleDeclaration>()
const sharedMemoryDeclarations = new WeakMap<WebAssembly.Module, SharedMemoryModuleDeclaration>()
export function declareThreadModule(
  module: WebAssembly.Module,
  declaration: ThreadModuleDeclaration,
): void {
  threadDeclarations.set(module, declaration)
  sharedMemoryDeclarations.set(module, Object.freeze({ ...declaration, threaded: true }))
}
export function threadModuleDeclaration(
  module: WebAssembly.Module,
): ThreadModuleDeclaration | undefined {
  return threadDeclarations.get(module)
}
export function declareSharedMemoryModule(
  module: WebAssembly.Module,
  declaration: SharedMemoryModuleDeclaration,
): void {
  // Prepared continuation validation already recorded these exact bytes with
  // the guard. Keep the richer facts when source inspection finishes later.
  if (threadDeclarations.get(module)?.initializerGuard) return
  sharedMemoryDeclarations.set(module, declaration)
  if (declaration.threaded) {
    threadDeclarations.set(
      module,
      Object.freeze({
        initialPages: declaration.initialPages,
        actualMaximumPages: declaration.actualMaximumPages,
        sourceMaximumPages: declaration.sourceMaximumPages,
      }),
    )
  }
}
export function sharedMemoryModuleDeclaration(
  module: WebAssembly.Module,
): SharedMemoryModuleDeclaration | undefined {
  return sharedMemoryDeclarations.get(module)
}
type Signature = { parameters: number[]; results: number[] }
type ThreadFunctionImport = { module: string; name: string; type: number }
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
function text(reader: Reader): string {
  return decoder.decode(reader.take(reader.u32()))
}
function signature(reader: Reader): Signature {
  if (reader.byte() !== 0x60) throw new WebAssembly.CompileError("Unsupported thread function type")
  const parameters = Array.from({ length: reader.u32() }, () => reader.byte())
  const results = Array.from({ length: reader.u32() }, () => reader.byte())
  return { parameters, results }
}
function matchesSignature(
  value: Signature | undefined,
  parameters: readonly number[],
  results: readonly number[],
): boolean {
  return (
    value !== undefined &&
    value.parameters.length === parameters.length &&
    value.results.length === results.length &&
    value.parameters.every((item, index) => item === parameters[index]) &&
    value.results.every((item, index) => item === results[index])
  )
}
const hasThreadEntry = (exported: ReadonlyMap<string, Signature | undefined>): boolean =>
  matchesSignature(exported.get(WasiThreads.Start), [WasmValType.I32, WasmValType.I32], [])
function threadSections(data: Uint8Array): Map<number, Uint8Array> | undefined {
  const reader = new Reader(data)
  reader.take(PREAMBLE_BYTES)
  const sections = new Map<number, Uint8Array>()
  while (reader.position < data.length) {
    const id = reader.byte()
    const body = reader.take(reader.u32())
    if (id) sections.set(id, body)
    else {
      const custom = text(new Reader(body))
      if (custom === WasmCustomSection.Dylink0 || custom === WasmCustomSection.Dylink)
        return undefined
    }
  }
  return sections
}
function threadImports(data: Uint8Array | undefined) {
  const imports = new Reader(data ?? new Uint8Array([0]))
  const functions: ThreadFunctionImport[] = []
  const memories: { module: string; name: string; declaration: MemoryDeclaration }[] = []
  const count = imports.u32()
  for (let index = 0; index < count; index++) {
    const module = text(imports),
      name = text(imports),
      kind = imports.byte()
    if (kind === 0) functions.push({ module, name, type: imports.u32() })
    else if (kind === 2) memories.push({ module, name, declaration: memory(imports, "imported") })
    else return undefined
  }
  return { functions, memories }
}
function isThreadSpawn(value: ThreadFunctionImport): boolean {
  return value.module === WasiThreads.Module && value.name === WasiThreads.Spawn
}

/** Source-only admission. Reflection cannot certify imported memory limits or function types. */
export function inspectThreadSource(data: Uint8Array): ThreadModuleDeclaration | undefined {
  const sections = threadSections(data)
  if (!sections) return undefined
  const imported = threadImports(sections.get(WasmSection.Import))
  if (!imported?.functions.some(isThreadSpawn)) return undefined
  return threadedMemory(sections, imported, commandSignatures(sections, imported.functions))
}

function threadedMemory(
  sections: Map<number, Uint8Array>,
  imported: NonNullable<ReturnType<typeof threadImports>>,
  signatures: ReturnType<typeof commandSignatures>,
): ThreadModuleDeclaration {
  const { functions, memories } = imported
  const fail = (): never => {
    throw new WebAssembly.CompileError("Unsupported threaded Preview 1 source shape or signature")
  }
  const importedMemory = memories[0]
  if (
    memories.length !== 1 ||
    !importedMemory ||
    importedMemory.module !== WasmImportModule.Env ||
    importedMemory.name !== WASM_MEMORY_NAME ||
    importedMemory.declaration.kind !== "shared"
  )
    fail()
  const spawns = functions.filter(isThreadSpawn)
  if (sections.has(WasmSection.Memory) || spawns.length !== 1) fail()
  const { types, exported } = signatures
  if (!matchesSignature(types[spawns[0]!.type], [WasmValType.I32], [WasmValType.I32])) fail()
  if (!matchesSignature(exported.get("_start"), [], []) || !hasThreadEntry(exported)) fail()
  const declaration = importedMemory!.declaration
  if (declaration.kind !== "shared") return fail()
  return Object.freeze({
    initialPages: declaration.initialPages,
    actualMaximumPages: admittedMemory(declaration),
    sourceMaximumPages: declaration.maximumPages,
  })
}

/**
 * Source-only admission for any module that imports one bounded shared `env.memory`, threaded
 * (`wasi.thread-spawn` + `wasi_thread_start`) or not. `admittedMaximumPages` decides the maximum
 * it runs with; the page's reservation ledger charges and bounds it.
 */
export function inspectSharedMemorySource(
  data: Uint8Array,
): SharedMemoryModuleDeclaration | undefined {
  const sections = threadSections(data)
  if (!sections) return undefined
  const imported = threadImports(sections.get(WasmSection.Import))
  if (!imported) return undefined
  const { functions, memories } = imported
  if (functions.some(isThreadSpawn)) {
    const declaration = threadedMemory(sections, imported, commandSignatures(sections, functions))
    return Object.freeze({ ...declaration, threaded: true })
  }
  if (!memories.some((entry) => entry.declaration.kind === "shared")) return undefined
  return inspectNonThreadedSharedMemory(sections, functions, memories)
}

function inspectNonThreadedSharedMemory(
  sections: Map<number, Uint8Array>,
  functions: readonly ThreadFunctionImport[],
  memories: readonly { module: string; name: string; declaration: MemoryDeclaration }[],
): SharedMemoryModuleDeclaration {
  const fail = (): never => {
    throw new WebAssembly.CompileError(
      "Unsupported non-threaded shared-memory Preview 1 source shape or signature",
    )
  }
  const importedMemory = memories[0]
  if (
    memories.length !== 1 ||
    !importedMemory ||
    importedMemory.module !== WasmImportModule.Env ||
    importedMemory.name !== WASM_MEMORY_NAME ||
    importedMemory.declaration.kind !== "shared" ||
    sections.has(WasmSection.Memory)
  ) {
    fail()
  }
  const { exported } = commandSignatures(sections, functions)
  if (!matchesSignature(exported.get("_start"), [], [])) fail()
  // A linker drops the import that nothing calls and keeps the entry for threads. Without the import none can begin.
  if (exported.has(WasiThreads.Start) && !hasThreadEntry(exported)) fail()
  const declaration = importedMemory!.declaration
  if (declaration.kind !== "shared") return fail()
  return Object.freeze({
    initialPages: declaration.initialPages,
    actualMaximumPages: admittedMemory(declaration),
    sourceMaximumPages: declaration.maximumPages,
    threaded: false,
  })
}

function admittedMemory({
  initialPages,
  maximumPages,
}: Extract<MemoryDeclaration, { kind: "shared" }>): WasmPages {
  const maximum = admittedMaximumPages(initialPages, maximumPages)
  if (maximum !== undefined) return pages(maximum)
  throw new WebAssembly.CompileError(
    `Unsupported shared memory: ${initialPages} initial pages exceed the ${SHARED_MEMORY_MAX_PAGES}-page ceiling`,
  )
}

function commandSignatures(
  sections: Map<number, Uint8Array>,
  functions: readonly ThreadFunctionImport[],
) {
  const typesReader = new Reader(sections.get(1) ?? new Uint8Array([0]))
  const types = Array.from({ length: typesReader.u32() }, () => signature(typesReader))

  const functionReader = new Reader(sections.get(3) ?? new Uint8Array([0]))
  const indices = functions
    .map((value) => value.type)
    .concat(Array.from({ length: functionReader.u32() }, () => functionReader.u32()))
  const exports = new Reader(sections.get(7) ?? new Uint8Array([0]))
  const exported = new Map<string, Signature | undefined>()
  const globals = new Map<string, number>()
  const definitions = new Map<string, number>()
  const exportCount = exports.u32()
  for (let index = 0; index < exportCount; index++) {
    const name = text(exports),
      kind = exports.byte(),
      position = exports.u32()
    if (kind === WasmImportKind.Function) {
      exported.set(name, types[indices[position] ?? -1])
      if (position >= functions.length) definitions.set(name, position)
    }
    if (kind === WasmImportKind.Global) globals.set(name, position)
  }
  return { types, exported, globals, definitions }
}

function staticImports(data: Uint8Array | undefined, threaded: boolean) {
  const imports = new Reader(data ?? new Uint8Array([0]))
  const functions: ThreadFunctionImport[] = []
  const memories: { module: string; name: string; declaration: MemoryDeclaration }[] = []
  let globals = 0
  let tags = 0
  const count = imports.u32()
  for (let index = 0; index < count; index++) {
    const module = text(imports),
      name = text(imports),
      kind = imports.byte()
    if (kind === WasmImportKind.Function) {
      functions.push({ module, name, type: imports.u32() })
    } else if (kind === WasmImportKind.Memory) {
      memories.push({ module, name, declaration: memory(imports, "imported") })
    } else if (!threaded && kind === WasmImportKind.Global) {
      skipValueType(imports)
      const mutable = imports.byte()
      if (mutable !== 0) return undefined
      globals++
    } else if (!threaded && kind === WasmImportKind.Tag) {
      imports.byte()
      imports.u32()
      tags++
    } else {
      return undefined
    }
  }
  return { functions, memories, globals, tags }
}

/** Reflection omits function signatures, global mutability and the start section. */
export function inspectStaticCommand(data: Uint8Array, threaded: boolean) {
  const sections = threadSections(data)
  if (!sections || sections.has(WasmSection.Start) !== threaded) return
  const imported = staticImports(sections.get(WasmSection.Import), threaded)
  if (!imported || imported.memories.length !== Number(threaded)) return
  const signatures = commandSignatures(sections, imported.functions)
  const { exported, globals, definitions } = signatures
  const funcSection = sections.get(WasmSection.Function)
  const definedFunctions = funcSection ? new Reader(funcSection).u32() : 0
  return {
    thread: threaded ? threadedMemory(sections, imported, signatures) : undefined,
    sections,
    definitions,
    functions: imported.functions,
    totalFunctions: imported.functions.length + definedFunctions,
    importedGlobals: imported.globals,
    importedTags: imported.tags,
    matches(name: string, parameters: readonly number[], results: readonly number[]) {
      return definitions.has(name) && matchesSignature(exported.get(name), parameters, results)
    },
    global(name: string) {
      const index = globals.get(name)
      const body = sections.get(WasmSection.Global)
      if (index === undefined || !body) return
      return { index, body: new Reader(body) }
    },
  }
}
