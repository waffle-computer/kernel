import assert from "node:assert/strict"
import { execFileSync, type ExecFileSyncOptions } from "node:child_process"
import { createHash } from "node:crypto"
import {
  accessSync,
  constants,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { delimiter, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as wasmFormat from "./wasm-format.ts"
import { PROGRAM_MAX_MEMORY_PAGES } from "./shared-memory-limits.ts"
import { BinaryReader, type FunctionSignature, readFunctionTypes } from "./program-fork-wasm.ts"
import { wasmImports } from "./wasm-function-imports.ts"

const { WasmCustomSection, WasmJsKind, WasmSection, WasmValType } = wasmFormat

export const programOptimizer = {
  version: "wasm-opt version 133 (version_133)",
  linuxX64Sha256: "8f25e9fd5db0fc5f210003aaa432922feb2e52d309e430def2f929e34da9466b",
  archiveSha256: "2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489",
  archive: "binaryen-version_133-x86_64-linux.tar.gz",
} as const

export const programOptimizationPolicy = "waffle-program-size-v2"
/** Default hang cap for single-threaded `wasm-opt` on large modules (30 minutes). */
export const DEFAULT_OPTIMIZER_TIMEOUT_MS = 1_800_000
/** Portable 32-bit signed integer timeout ceiling across Node and Bun subprocess runners. */
export const MAX_OPTIMIZER_TIMEOUT_MS = 2_147_483_647
export const programOptimizationEnvironment = {
  BINARYEN_CORES: "1",
  LC_ALL: "C",
  TZ: "UTC",
} as const

/**
 * The most IR nodes a function may have for `wasm-opt` to inline it into its only caller. Binaryen
 * sets no limit, so it can build bodies just under the 100,000 bytes that Safari's optimizing tier
 * accepts. Wafflify's interrupt checks then push them over, and it refuses the program.
 *
 * Binaryen estimates 2.5 bytes per node, so 10,000 nodes are a quarter of that size. The limit
 * bounds the inlined function, not the caller it grows, so Wafflify still checks every body. A
 * caller of many functions can need less, and nothing needs more.
 */
const ONE_CALLER_INLINE_MAX_NODES = 10_000

const programOptimizationBaseFlags: readonly string[] = [
  "--mvp-features",
  "--enable-simd",
  "--enable-sign-ext",
  "--enable-mutable-globals",
  "--enable-nontrapping-float-to-int",
  "--enable-bulk-memory",
  "--enable-reference-types",
  "--enable-multivalue",
  "--enable-extended-const",
  "--enable-exception-handling",
  "--skip-pass=remove-unused-module-elements",
  "--no-inline=__wasi_fd_*",
  "--no-inline=__wasilibc_populate_preopens",
  "--strip-dwarf",
]

const ONE_CALLER_INLINE_FLAG = "--one-caller-inline-max-function-size="

/** The levels `wasm-opt` may run at. A program gets `Size` unless its build asks for `Speed`. */
export const ProgramOptimizationLevel = { Size: "-Oz", Speed: "-O3" } as const

export type ProgramOptimizationLevel =
  (typeof ProgramOptimizationLevel)[keyof typeof ProgramOptimizationLevel]

const programOptimizationLevels: readonly unknown[] = Object.values(ProgramOptimizationLevel)

export function isProgramOptimizationLevel(level: unknown): level is ProgramOptimizationLevel {
  return programOptimizationLevels.includes(level)
}

/** What a program's build chooses about `wasm-opt`. */
export interface ProgramOptimizationSettings {
  /** `Size` when omitted. */
  readonly level?: ProgramOptimizationLevel
  /** The most IR nodes of a function that is inlined into its only caller, 10,000 when omitted and at most. */
  readonly oneCallerInlineMaxNodes?: number
}

const isOneCallerLimit = (nodes: number) =>
  Number.isSafeInteger(nodes) && nodes >= 0 && nodes <= ONE_CALLER_INLINE_MAX_NODES

/** Everything `wasm-opt` is told about a program with these settings. */
export function programOptimizationFlagsFor({
  level = ProgramOptimizationLevel.Size,
  oneCallerInlineMaxNodes = ONE_CALLER_INLINE_MAX_NODES,
}: ProgramOptimizationSettings): readonly string[] {
  assert.ok(isProgramOptimizationLevel(level), `Unknown wasm-opt level: ${String(level)}`)
  assert.ok(
    isOneCallerLimit(oneCallerInlineMaxNodes),
    `oneCallerInlineMaxNodes must be an integer from 0 to ${ONE_CALLER_INLINE_MAX_NODES}, got ${String(oneCallerInlineMaxNodes)}`,
  )
  return programOptimizationBaseFlags.concat(
    `${ONE_CALLER_INLINE_FLAG}${oneCallerInlineMaxNodes}`,
    level,
    "-g",
  )
}

/** The settings that recorded flags name. A validator compares all flags with those for these
 * settings, so a value that no build can choose fails there. */
export function recordedOptimizationSettings(flags: unknown): ProgramOptimizationSettings {
  const recorded: readonly unknown[] = Array.isArray(flags) ? flags : []
  const limit = recorded.find((flag) => String(flag).startsWith(ONE_CALLER_INLINE_FLAG))
  const nodes = Number(String(limit).slice(ONE_CALLER_INLINE_FLAG.length))
  return {
    level: recorded.find(isProgramOptimizationLevel),
    oneCallerInlineMaxNodes: isOneCallerLimit(nodes) ? nodes : undefined,
  }
}

export const programOptimizationFlags = programOptimizationFlagsFor({})

export const programReleaseEnvironment = {
  CARGO_PROFILE_RELEASE_OPT_LEVEL: "z",
  CARGO_PROFILE_RELEASE_LTO: "fat",
  CARGO_PROFILE_RELEASE_PANIC: "abort",
  CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "1",
  CARGO_PROFILE_RELEASE_DEBUG: "0",
  CARGO_PROFILE_RELEASE_STRIP: "debuginfo",
} as const

export const programCOptimizationFlags = ["-Oz", "-flto"] as const

export interface ProgramOptimization extends ProgramOptimizationSettings {
  readonly source: string
  readonly destination: string
  readonly verifyInput?: (path: string) => void
  readonly verify: (optimizedPath: string) => void
  readonly producerReceipt?: string
  /** For a memory that the program defines without a maximum. The program ceiling when omitted. */
  readonly memoryMaximumPages?: number
  /**
   * The numbers of the tables that a program makes larger. It is asked only about a program with a
   * table without a maximum, which is refused when this is omitted.
   */
  readonly growingTables?: (program: Uint8Array) => ReadonlySet<number>
}

export interface OptimizerOptions {
  readonly executable?: string
  readonly execute?: (
    executable: string,
    args: readonly string[],
    options: ExecFileSyncOptions,
  ) => string | Buffer
  readonly timeoutMs?: number
}

export function resolveOptimizerTimeout(timeoutMs?: number): number {
  if (timeoutMs === undefined) return DEFAULT_OPTIMIZER_TIMEOUT_MS
  assert.ok(
    typeof timeoutMs === "number" &&
      Number.isSafeInteger(timeoutMs) &&
      timeoutMs > 0 &&
      timeoutMs <= MAX_OPTIMIZER_TIMEOUT_MS,
    `Optimizer timeoutMs must be an integer between 1 and ${MAX_OPTIMIZER_TIMEOUT_MS}, got ${String(timeoutMs)}`,
  )
  return timeoutMs
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const identity = (bytes: Uint8Array) => ({ bytes: bytes.byteLength, sha256: sha256(bytes) })

class Reader {
  offset = 0
  readonly bytes: Uint8Array
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }
  integer() {
    let value = 0
    let shift = 0
    for (;;) {
      const byte = this.bytes[this.offset++]
      assert.ok(byte !== undefined, "Truncated Wasm integer")
      value += (byte & 127) * 2 ** shift
      if (!(byte & 128)) return value
      shift += 7
      assert.ok(shift < 35, "Oversized Wasm integer")
    }
  }
  take(length: number) {
    const start = this.offset
    this.offset += length
    assert.ok(this.offset <= this.bytes.length, "Truncated Wasm section")
    return this.bytes.subarray(start, this.offset)
  }
}

function sections(bytes: Uint8Array) {
  const reader = new Reader(bytes)
  assert.deepEqual(Array.from(reader.take(8)), [0, 97, 115, 109, 1, 0, 0, 0])
  const result: { kind: number; name: string; bytes: Uint8Array; raw: Uint8Array }[] = []
  while (reader.offset < bytes.length) {
    const start = reader.offset
    const kind = reader.take(1)[0]
    assert.ok(kind !== undefined)
    const payload = reader.take(reader.integer())
    const custom = new Reader(payload)
    const name = kind === 0 ? new TextDecoder().decode(custom.take(custom.integer())) : ""
    result.push({ kind, name, bytes: payload, raw: bytes.subarray(start, reader.offset) })
  }
  return result
}

const supportedFeatures = new Set([
  "mutable-globals",
  "nontrapping-fptoint",
  "bulk-memory",
  "sign-ext",
  "reference-types",
  "multivalue",
  "extended-const",
  "exception-handling",
  "bulk-memory-opt",
  "call-indirect-overlong",
  // wasm32-wasip1-threads programs: shared memory and atomic instructions.
  "atomics",
  // Vector instructions, for programs whose own build asks for them.
  "simd128",
])

function targetFeatures(metadata: ReturnType<typeof sections>) {
  const result = new Map<string, number>()
  for (const section of metadata.filter((entry) => entry.name === "target_features")) {
    const reader = new Reader(section.bytes)
    reader.take(reader.integer())
    const count = reader.integer()
    for (let index = 0; index < count; index++) {
      const prefix = reader.take(1)[0]
      assert.ok(prefix === 0x2b || prefix === 0x2d, "Invalid target feature prefix")
      const name = new TextDecoder("utf-8", { fatal: true }).decode(reader.take(reader.integer()))
      assert.ok(supportedFeatures.has(name), `Unsupported program target feature: ${name}`)
      assert.ok(!result.has(name), `Duplicate target feature: ${name}`)
      result.set(name, prefix)
    }
    assert.equal(reader.offset, reader.bytes.length, "Trailing target feature bytes")
  }
  return result
}

function integer(value: number) {
  const bytes: number[] = []
  do {
    const part = value & 127
    value >>>= 7
    bytes.push(part | (value ? 128 : 0))
  } while (value)
  return Buffer.from(bytes)
}

function retainTargetFeatures(before: ReturnType<typeof inspectInput>, output: Uint8Array) {
  const metadata = sections(output)
  const features = targetFeatures(metadata)
  for (const [name, prefix] of targetFeatures(before.metadata)) {
    const current = features.get(name)
    assert.ok(
      current === undefined || current === prefix,
      `Optimizer changed target feature: ${name}`,
    )
    features.set(name, prefix)
  }
  const text = (value: string) =>
    Buffer.concat([integer(Buffer.byteLength(value)), Buffer.from(value)])
  const entries = Array.from(features, ([name, prefix]) =>
    Buffer.concat([Buffer.from([prefix]), text(name)]),
  )
  const payload = Buffer.concat([text("target_features"), integer(features.size)].concat(entries))
  const section = Buffer.concat([Buffer.from([0]), integer(payload.length), payload])
  const retained = metadata
    .filter((entry) => entry.name !== "target_features")
    .map((entry) => entry.raw)
  const header: Uint8Array[] = [output.subarray(0, 8)]
  return Buffer.concat(header.concat(retained, [section]))
}

// Table limits count entries. A table of length SIG_IGN ends one slot below SIG_IGN.
const firstSignalSentinel = 0xffff_fffe
/** The flags of 32-bit limits that nobody shares. */
const LimitsFlags = { NoMaximum: 0, Maximum: 1 } as const

function skipTableType(reader: Reader) {
  const type = reader.take(1)[0]
  assert.ok(
    type === WasmValType.FuncRef || type === WasmValType.ExternRef,
    "Unsupported static command table type",
  )
}

/** The bytes of a table or memory section in which every entry has a maximum, or the section as it is when none lacks one. */
function sectionWithMaximums(
  { kind, bytes, raw }: ReturnType<typeof sections>[number],
  maximumFor: (minimum: number, index: number) => number,
): Uint8Array {
  const reader = new Reader(bytes)
  const count = reader.integer()
  const entries: Uint8Array[] = [integer(count)]
  let isChanged = false
  for (let index = 0; index < count; index++) {
    const start = reader.offset
    if (kind === WasmSection.Table) skipTableType(reader)
    const limits = reader.offset
    const flags = reader.integer()
    const minimum = reader.integer()
    if (flags & LimitsFlags.Maximum) reader.integer()
    if (flags !== LimitsFlags.NoMaximum) {
      entries.push(bytes.subarray(start, reader.offset))
      continue
    }
    isChanged = true
    const bounded = [LimitsFlags.Maximum, minimum, maximumFor(minimum, index)].map(integer)
    entries.push(bytes.subarray(start, limits), Buffer.concat(bounded))
  }
  if (!isChanged) return raw
  const payload = Buffer.concat(entries)
  return Buffer.concat([integer(kind), integer(payload.length), payload])
}

const unknownGrowth = () =>
  assert.fail("A table has no maximum, and nothing tells whether the program grows it")

/**
 * The program with the maximums that wasm-ld writes and Go's linker leaves out. A table gets its
 * minimum, so it can't grow into the signal sentinels. One that the program makes larger is
 * refused, because only its producer knows how large it may become. A memory gets
 * `memoryMaximumPages`, which the packed program then asks the kernel for. Maximums that are there
 * stay, and a program that has them all is returned as it is.
 */
function withMaximums(
  program: Uint8Array<ArrayBuffer>,
  {
    memoryMaximumPages = PROGRAM_MAX_MEMORY_PAGES,
    growingTables = unknownGrowth,
  }: Pick<ProgramOptimization, "memoryMaximumPages" | "growingTables">,
) {
  let growing: ReadonlySet<number> | undefined
  const tableMaximum = (minimum: number, index: number) => {
    growing ??= growingTables(program)
    assert.ok(
      !growing.has(index),
      `The program grows table ${index}, which has no maximum. Declare a maximum for it when you build the program.`,
    )
    return minimum
  }
  const memoryMaximum = (minimum: number) => {
    assert.ok(
      minimum <= memoryMaximumPages,
      `The program starts with ${minimum} pages of memory, more than its maximum of ${memoryMaximumPages}`,
    )
    return memoryMaximumPages
  }
  const before = sections(program)
  const after = before.map((section) => {
    if (section.kind === WasmSection.Table) return sectionWithMaximums(section, tableMaximum)
    if (section.kind === WasmSection.Memory) return sectionWithMaximums(section, memoryMaximum)
    return section.raw
  })
  if (after.every((raw, index) => raw === before[index]!.raw)) return program
  const header: Uint8Array[] = [program.subarray(0, 8)]
  return Buffer.concat(header.concat(after))
}

export function verifyCommandTables(
  bytes: Uint8Array,
  module: WebAssembly.Module,
  metadata = sections(bytes),
) {
  assert.ok(
    !WebAssembly.Module.imports(module).some((entry) => entry.kind === WasmJsKind.Table),
    "Static commands must define their own tables",
  )
  const tables = metadata.find((section) => section.kind === WasmSection.Table)
  if (!tables) return
  const reader = new Reader(tables.bytes)
  const count = reader.integer()
  for (let index = 0; index < count; index++) {
    skipTableType(reader)
    assert.equal(
      reader.integer(),
      LimitsFlags.Maximum,
      "Expected a bounded table32 for signal sentinels",
    )
    reader.integer() // The engine already checked that the minimum fits the maximum.
    assert.ok(reader.integer() <= firstSignalSentinel, "Table overlaps reserved signal sentinels")
  }
}

/** A value type as its bytes. That of a typed reference has a second number, for what it refers to. */
function valueType(section: BinaryReader): readonly number[] {
  const type = section.byte()
  const isTyped = type === WasmValType.Ref || type === WasmValType.RefNull
  return isTyped ? [type, section.integer()] : [type]
}

/** The function types of the module by index. */
function functionTypes(metadata: ReturnType<typeof sections>) {
  const section = metadata.find(({ kind }) => kind === WasmSection.Type)
  return section ? readFunctionTypes("program", new BinaryReader(section.bytes), valueType) : []
}

/**
 * What the program asks its host for. Linkers may list a function once for each package that
 * declares it, and wasm-opt merges these, so functions are compared by name and type and not by
 * their number or order. A name has one type: the host has one function for it. All other imports
 * are compared by order, name and kind, and not by type.
 */
function requestedImports(
  bytes: Uint8Array,
  module: WebAssembly.Module,
  metadata: ReturnType<typeof sections>,
) {
  const types = functionTypes(metadata)
  const functions = new Map<string, FunctionSignature<readonly number[]>>()
  for (const { module: from, name, type } of wasmImports(bytes, wasmFormat)) {
    if (type === undefined) continue
    // Both names can have dots, so the text for people doesn't tell two imports apart.
    const key = JSON.stringify([from, name])
    const signature = types[type]
    assert.ok(signature !== undefined, `Missing type of program import ${from}.${name}`)
    assert.deepEqual(
      functions.get(key) ?? signature,
      signature,
      `Program imports ${from}.${name} with different types`,
    )
    functions.set(key, signature)
  }
  const others = WebAssembly.Module.imports(module).filter(
    ({ kind }) => kind !== WasmJsKind.Function,
  )
  return { functions, others }
}

function inspectInput(bytes: Uint8Array<ArrayBuffer>, module = new WebAssembly.Module(bytes)) {
  const metadata = sections(bytes)
  const relocatable = metadata.find(
    (section) => section.name === WasmCustomSection.Linking || section.name.startsWith("reloc."),
  )
  assert.ok(!relocatable, "Relocatable objects must be linked before program optimization")
  verifyCommandTables(bytes, module, metadata)
  targetFeatures(metadata)
  return { module, metadata, imports: requestedImports(bytes, module, metadata) }
}

function verifyStructure(before: ReturnType<typeof inspectInput>, bytes: Uint8Array<ArrayBuffer>) {
  const after = inspectInput(bytes)
  assert.deepEqual(after.imports, before.imports, "Optimizer changed program imports")
  assert.deepEqual(
    WebAssembly.Module.exports(after.module),
    WebAssembly.Module.exports(before.module),
    "Optimizer changed program exports",
  )
  const memory = (input: typeof before) =>
    input.metadata.filter((section) => section.kind === 5).map((section) => section.bytes)
  assert.deepEqual(memory(after), memory(before), "Optimizer changed program memory limits")
  const dynamic = (input: typeof before) =>
    input.metadata
      .filter(
        (section) =>
          section.name === WasmCustomSection.Dylink || section.name === WasmCustomSection.Dylink0,
      )
      .map((section) => ({ name: section.name, bytes: section.bytes }))
  assert.deepEqual(dynamic(after), dynamic(before), "Optimizer changed dynamic linking metadata")
  return after
}

/** Fixture commands opt into PATH lookup. Program builds use a configured path or the local install. */
export function programOptimizerPath(
  root: string,
  env: NodeJS.ProcessEnv,
  options: { searchPath?: boolean } = {},
): string {
  const override = env.WASM_OPT
  const local = resolve(root, ".build/binaryen-version_133/bin/wasm-opt")
  const candidates = []
  if (!options.searchPath || override?.includes("/")) candidates.push(override ?? local)
  else {
    if (!override) candidates.push(local)
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      if (dir) candidates.push(resolve(dir, override || "wasm-opt"))
    }
  }
  for (const path of candidates) {
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return realpathSync(path)
    } catch {
      continue
    }
  }
  throw new Error(`Set WASM_OPT to the pinned ${programOptimizer.version} executable.`)
}

export function verifyProgramOptimizer(executable: string) {
  assert.equal(process.platform, "linux", "Pinned optimizer currently requires Linux x64")
  assert.equal(process.arch, "x64", "Pinned optimizer currently requires Linux x64")
  assert.equal(
    sha256(readFileSync(executable)),
    programOptimizer.linuxX64Sha256,
    `Unpinned wasm-opt executable. Set WASM_OPT to ${programOptimizer.version}.`,
  )
}

function tool(options: OptimizerOptions) {
  const executable = options.executable
    ? realpathSync(options.executable)
    : programOptimizerPath(fileURLToPath(new URL("..", import.meta.url)), process.env)
  verifyProgramOptimizer(executable)
  const execute = options.execute ?? execFileSync
  const env = programOptimizationEnvironment
  const version = execute(executable, ["--version"], { env, encoding: "utf8" }).toString().trim()
  assert.equal(version, programOptimizer.version, "Unexpected wasm-opt version")
  return { executable, execute, env }
}

export function assertSeparateSource(source: string, destination: string) {
  assert.notEqual(source, destination, "Compiler input and staged output must differ")
  let target
  try {
    target = lstatSync(destination)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    throw error
  }
  assert.ok(
    target.isFile() && !target.isSymbolicLink(),
    "Staged destination must be a regular file",
  )
  const input = statSync(source)
  assert.ok(
    input.dev !== target.dev || input.ino !== target.ino,
    "Staged destination aliases compiler input",
  )
}

export function optimizeProgram(program: ProgramOptimization, options: OptimizerOptions = {}) {
  const timeout = resolveOptimizerTimeout(options.timeoutMs)
  const flags = programOptimizationFlagsFor(program)
  const source = realpathSync(program.source)
  const destination = resolve(program.destination)
  assertSeparateSource(source, destination)
  const input = readFileSync(source)
  const module = new WebAssembly.Module(input)
  const bounded = withMaximums(input, program)
  // Maximums change nothing else, so the module still tells the imports and exports.
  const before = inspectInput(bounded, module)
  const optimizer = tool(options)
  const producerReceipt =
    program.producerReceipt === undefined ? null : identity(readFileSync(program.producerReceipt))
  const scratch = mkdtempSync(resolve(dirname(destination), ".program-optimize-"))
  try {
    const stagedInput = resolve(scratch, "input.wasm")
    const optimized = resolve(scratch, "optimized.wasm")
    writeFileSync(stagedInput, bounded, { flag: "wx" })
    if (program.verifyInput) {
      program.verifyInput(stagedInput)
      assert.equal(
        sha256(readFileSync(stagedInput)),
        sha256(bounded),
        "Verifier changed optimizer input",
      )
    }
    optimizer.execute(optimizer.executable, [stagedInput].concat(flags, ["-o", optimized]), {
      env: optimizer.env,
      stdio: "pipe",
      timeout,
    })
    const output = retainTargetFeatures(before, readFileSync(optimized))
    writeFileSync(optimized, output)
    const after = verifyStructure(before, output)
    program.verify(optimized)
    assert.equal(
      sha256(readFileSync(optimized)),
      sha256(output),
      "Verifier changed optimizer output",
    )
    assert.equal(
      sha256(readFileSync(source)),
      sha256(input),
      "Compiler input changed during optimization",
    )
    const derivation = {
      format: 1,
      stage: "wasm-opt-before-name-strip",
      optimizer: {
        policy: programOptimizationPolicy,
        version: programOptimizer.version,
        sha256: programOptimizer.linuxX64Sha256,
        flags: Array.from(flags),
        environment: optimizer.env,
      },
      input: identity(input),
      output: identity(output),
      producerReceipt,
      customSections: after.metadata
        .filter((section) => section.kind === 0)
        .map((section) => ({ name: section.name, ...identity(section.bytes) })),
    }
    renameSync(optimized, destination)
    return derivation
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
