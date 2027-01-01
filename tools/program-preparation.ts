// The derivation contract shared by the repository CLI and the published Wasm tool.
import assert from "node:assert/strict"
import type { PreparedReceipt } from "#prepared-receipt"
import {
  programBytesIdentity,
  transformationProvenance,
  validateDerivation,
  type ProgramIdentity,
  type ProgramPreparation,
} from "./program-derivation.ts"
import { verifyCommandTables } from "./program-optimize.ts"
import { definitionNames, type ProgramFunctionLayout } from "./program-symbols.ts"
import { WAFFLIFY_MODULE } from "./program-fork-verifier.ts"
import { BinaryReader, skipConstExpr } from "./program-fork-wasm.ts"
import { WasmImportKind, WasmMutability, WasmOp, WasmSection, WasmValType } from "./wasm-format.ts"
import { wasmImports } from "./wasm-function-imports.ts"

type InterruptRewriteProfile = PreparedReceipt["profile"]

/** The native build loads runtime source. A published build resolves the installed package. */
export interface PreparationRuntime {
  readonly format: typeof import("./wasm-format.ts")
  readonly profiles: {
    readonly InterruptProfile: {
      readonly Ordinary: InterruptRewriteProfile
      readonly Supervised: InterruptRewriteProfile
    }
  }
  readonly declarations: {
    inspectThreadSource(bytes: Uint8Array): unknown
    inspectSharedMemorySource?(bytes: Uint8Array): unknown
  }
  readonly prepared: {
    readonly WAFFLIFY_REVISION: number
    parsePreparedReceipt(receipt: unknown): PreparedReceipt
  }
  readonly rewriter: { readonly INTERRUPT_REWRITER_REVISION: number }
}

export type ProcessProgram = (
  stripped: Uint8Array,
  profile: InterruptRewriteProfile,
) => { readonly bytes: Uint8Array<ArrayBuffer>; readonly receipt: PreparedReceipt }

/** The derivation operation that records a `wafflify process` run. */
export const wafflifyProcessOperation = "wafflify-process"
const ATOMIC_IMPORT = "__waffle_atomic"
const STORE_NOTES_EXPORT = "store_notes"
const STORE_NOTES_HEADER = 16
const WASM_PREAMBLE_BYTES = 8
const I32_LEB_BYTES = 5

/** The generated module beside each prepared program, which its package index imports. */
export const preparedModuleSuffix = "-prepared.ts"

export interface WafflifyOptions {
  /** Byte address of the guest reservation, including its header. */
  readonly storeNotes?: number
}

interface WafflifyIdentity extends WafflifyOptions {
  readonly revision: number
  readonly interruptRevision: number
}

/** What `wafflify process` did to one program, as the derivation records it. */
export interface WafflifyProcessOperation extends WafflifyIdentity {
  readonly operation: typeof wafflifyProcessOperation
  readonly input: ProgramIdentity
  readonly output: ProgramIdentity
  readonly receipt: PreparedReceipt
}

export function storeNotesAddress(value: unknown): number | undefined {
  if (value === undefined) return
  assert.ok(
    typeof value === "number" &&
      value > 0 &&
      value <= 0xffff_ffff &&
      value % STORE_NOTES_HEADER === 0,
    "storeNotes must name an aligned reservation in wasm32 memory",
  )
  return value
}

/** Keep the recipe inputs identical in cache keys and the recorded operation. */
export function wafflifyIdentity(
  { prepared, rewriter }: PreparationRuntime,
  options: WafflifyOptions,
): WafflifyIdentity {
  const storeNotes = storeNotesAddress(options.storeNotes)
  return {
    revision: prepared.WAFFLIFY_REVISION,
    interruptRevision: rewriter.INTERRUPT_REWRITER_REVISION,
    ...(storeNotes !== undefined && { storeNotes }),
  }
}

function storeNotesIndex(section: BinaryReader): number {
  for (let left = section.integer(); left > 0; left--) {
    const name = section.name()
    const kind = section.byte()
    const index = section.integer()
    if (name !== STORE_NOTES_EXPORT) continue
    assert.equal(kind, WasmImportKind.Global, "store_notes must export a global")
    return index
  }
  assert.fail("Missing store_notes export")
}

function storeNotesInitializer(globals: BinaryReader, index: number): number {
  assert.ok(index >= 0 && index < globals.integer(), "store_notes must be defined")
  const referenced = new Set<number>()
  for (let i = 0; i < index; i++) {
    const type = globals.byte()
    if (type === WasmValType.Ref || type === WasmValType.RefNull) globals.signed(I32_LEB_BYTES)
    globals.byte() // mutability
    skipConstExpr(globals, STORE_NOTES_EXPORT, referenced)
  }
  assert.equal(globals.byte(), WasmValType.I32, "store_notes must be i32")
  assert.equal(globals.byte(), WasmMutability.Const, "store_notes must be immutable")
  assert.equal(globals.byte(), WasmOp.I32Const, "store_notes must be an i32 constant")
  const pointer = globals.signed(I32_LEB_BYTES) >>> 0
  assert.equal(globals.byte(), WasmOp.End, "Invalid store_notes initializer")
  return pointer
}

/** Read the initializer without allocating the guest's memory or running its start function. */
function storeNotesPointer(bytes: Uint8Array, importedGlobals: number): number {
  const module = new BinaryReader(bytes)
  module.slice(WASM_PREAMBLE_BYTES)
  let globals: BinaryReader | undefined
  while (module.offset < bytes.length) {
    const kind = module.byte()
    const body = module.slice(module.integer())
    if (kind === WasmSection.Global) globals = new BinaryReader(body)
    if (kind !== WasmSection.Export) continue
    assert.ok(globals, "Missing store_notes global")
    return storeNotesInitializer(globals, storeNotesIndex(new BinaryReader(body)) - importedGlobals)
  }
  assert.fail("Missing store_notes export")
}

/** The stripped program's imported function count and definitions, from the function map, which
 * names every definition: its sources are exactly the definitions' indices. */
function definitionLayout(receipt: PreparedReceipt): ProgramFunctionLayout {
  const sources = new Set<number>()
  for (const [, source, count] of receipt.functions)
    for (let offset = 0; offset < count; offset++) sources.add(source + offset)
  if (!sources.size) return { importedFunctions: 0, definitions: 0 }
  const first = Math.min(...sources)
  assert.equal(Math.max(...sources) - first + 1, sources.size, "The function map has a gap")
  return { importedFunctions: first, definitions: sources.size }
}

/** The generated module a package's index imports for one program's receipt. `copies` are the endings of the program's
 * files of copies. Bundlers publish these files because the module names them as `new URL(..., import.meta.url)`. */
export function preparedReference(
  base: string,
  receipt: PreparedReceipt,
  copies: readonly string[] = [],
): string {
  const addresses = copies.map(
    (suffix) => `    new URL(${JSON.stringify(`./${base}${suffix}`)}, import.meta.url).href,`,
  )
  const described = JSON.stringify(receipt, null, 2)
  const prepared = addresses.length
    ? [described.slice(0, -"\n}".length).concat(","), '  "copies": [']
        .concat(addresses, "  ]", "}")
        .join("\n")
    : described
  return [
    `// Generated by Waffle program staging from ${base}-program.json. Do not edit.`,
    'import type { PreparedReceipt } from "@waffle-os/runtime/programs"',
    "",
    `export const prepared = ${prepared} as const satisfies PreparedReceipt`,
    "",
  ].join("\n")
}

function preparationValidation(preparingRuntime: () => PreparationRuntime) {
  /** The interrupt profile the runtime's loader infers for the program's bytes. */
  function programProfile(bytes: Uint8Array): InterruptRewriteProfile {
    const { declarations, profiles } = preparingRuntime()
    const shared = declarations.inspectSharedMemorySource
      ? declarations.inspectSharedMemorySource(bytes)
      : declarations.inspectThreadSource(bytes)
    return shared ? profiles.InterruptProfile.Supervised : profiles.InterruptProfile.Ordinary
  }

  /** Checks a recorded `wafflify-process` operation, whose identities the derivation already linked
   * to the strip and the final bytes: this tool and rewriter revision, and a well-formed receipt
   * naming the same bytes, with the profile the loader infers for them. */
  function validateWafflifyProcess(
    operation: Record<string, unknown>,
    finalBytes: Uint8Array,
  ): PreparedReceipt {
    const { prepared, rewriter } = preparingRuntime()
    assert.equal(
      operation.revision,
      prepared.WAFFLIFY_REVISION,
      `Program was prepared by wafflify revision ${String(operation.revision)}; this tree prepares revision ${prepared.WAFFLIFY_REVISION}. Rebuild the program.`,
    )
    assert.equal(
      operation.interruptRevision,
      rewriter.INTERRUPT_REWRITER_REVISION,
      "Program was prepared under another interrupt rewriter revision",
    )
    assert.notDeepEqual(
      operation.output,
      operation.input,
      "wafflify process left the program unchanged",
    )
    const receipt = prepared.parsePreparedReceipt(operation.receipt)
    assert.deepEqual(
      receipt.source,
      operation.input,
      "Prepared receipt source differs from its input",
    )
    assert.deepEqual(receipt.output, operation.output, "Prepared receipt output differs")
    assert.equal(
      receipt.profile,
      programProfile(finalBytes),
      "Prepared receipt profile differs from the bytes",
    )
    assertInstrumentation(finalBytes, receipt.profile, storeNotesAddress(operation.storeNotes))
    return receipt
  }

  /** Include the mapped atomic only when the recipe selected store notes. */
  function preparedInstrumentationImports(
    profile: InterruptRewriteProfile,
    noted = false,
  ): string[] {
    const { format, profiles } = preparingRuntime()
    const waits: string[] =
      profile === profiles.InterruptProfile.Supervised ? Object.values(format.WasmWaitImport) : []
    return [format.WASM_FATAL_IMPORT].concat(waits, noted ? [ATOMIC_IMPORT] : [])
  }

  function assertInstrumentation(
    bytes: Uint8Array,
    profile: InterruptRewriteProfile,
    storeNotes: number | undefined,
  ): void {
    const { format } = preparingRuntime()
    const imported = new Set<string>()
    let importedGlobals = 0
    for (const entry of wasmImports(bytes, format, WAFFLIFY_MODULE)) {
      if (entry.kind === WasmImportKind.Global) importedGlobals++
      if (
        entry.kind === WasmImportKind.Function &&
        entry.module === format.WasmImportModule.RuntimeProc
      )
        imported.add(entry.name)
    }
    assert.ok(
      imported.has(format.WASM_FATAL_IMPORT),
      "Prepared program lacks the interrupt instrumentation imports",
    )
    assert.equal(
      imported.has(ATOMIC_IMPORT),
      storeNotes !== undefined,
      "Store notes and atomic import disagree",
    )
    if (storeNotes !== undefined)
      assert.equal(
        storeNotesPointer(bytes, importedGlobals),
        storeNotes + STORE_NOTES_HEADER,
        "store_notes export differs from the reservation address",
      )
    const expected = preparedInstrumentationImports(profile)
    for (const name of Object.values(format.WasmWaitImport))
      assert.equal(
        imported.has(name),
        expected.includes(name),
        `Prepared program's ${name} import does not match its ${profile} profile`,
      )
  }

  return {
    programProfile,
    preparedInstrumentationImports,
    validateWafflifyProcess,
    assertInstrumentation,
  }
}

/** Validate a published program without loading a compiler or running a preparation step. */
export function validatePreparation(
  preparingRuntime: () => PreparationRuntime,
  derivation: unknown,
  finalBytes: Uint8Array,
  producerBytes?: Uint8Array,
  symbolBytes?: Uint8Array,
  expectedCommit?: string,
) {
  const { validateWafflifyProcess, preparedInstrumentationImports } =
    preparationValidation(preparingRuntime)
  const transformer = transformationProvenance()
  let receipt: PreparedReceipt | undefined
  let noted = false
  validateDerivation(
    derivation,
    finalBytes,
    producerBytes,
    symbolBytes,
    {
      kind: wafflifyProcessOperation,
      validate(operation, bytes) {
        receipt = validateWafflifyProcess(operation, bytes)
        noted = operation.storeNotes !== undefined
        return definitionLayout(receipt)
      },
    },
    expectedCommit === undefined ? transformer : { ...transformer, commit: expectedCommit },
  )
  assert.ok(receipt, "Missing prepared program receipt")
  return { receipt, imports: preparedInstrumentationImports(receipt.profile, noted) }
}

/** Wafflify sees the program without names and names the function that it refuses by its index. Its other messages can
 * have an index from after a pass that removed an import, so they get no name. */
const FUNCTION_INDEX = /\bfunction (\d+)(?= has a body of )/g

/** A program without usable names must not hide the error it is asked for. */
function namesIn(named: Uint8Array) {
  try {
    return definitionNames(named)
  } catch {
    return undefined
  }
}

/** The error with the names of the functions that its message has the indices of. */
function withFunctionNames(error: unknown, named: Uint8Array): unknown {
  if (!(error instanceof Error) || error.message.search(FUNCTION_INDEX) < 0) return error
  const known = namesIn(named)
  if (!known) return error
  const message = error.message.replaceAll(FUNCTION_INDEX, (reference, index) => {
    const name = known.names[Number(index) - known.importedFunctions]
    return name ? `${reference} \`${name}\`` : reference
  })
  return new Error(message, { cause: error })
}

export function preparationContract(
  preparingRuntime: () => PreparationRuntime,
  process: ProcessProgram,
  { storeNotes }: WafflifyOptions = {},
) {
  const {
    programProfile,
    preparedInstrumentationImports,
    validateWafflifyProcess,
    assertInstrumentation,
  } = preparationValidation(preparingRuntime)

  /** Runs the tool, whose errors then have names if `named` has them. */
  function runProcess(
    stripped: Uint8Array,
    profile: InterruptRewriteProfile,
    named: Uint8Array | undefined,
  ) {
    try {
      return process(stripped, profile)
    } catch (error) {
      throw named ? withFunctionNames(error, named) : error
    }
  }

  function processProgram(
    stripped: Uint8Array,
    named?: Uint8Array,
  ): {
    readonly bytes: Uint8Array
    readonly operation: WafflifyProcessOperation
  } {
    const profile = programProfile(stripped)
    const { bytes, receipt } = runProcess(stripped, profile, named)
    verifyCommandTables(bytes, new WebAssembly.Module(bytes))
    const identity = wafflifyIdentity(preparingRuntime(), { storeNotes })
    assertInstrumentation(bytes, profile, identity.storeNotes)
    return {
      bytes,
      operation: {
        operation: wafflifyProcessOperation,
        ...identity,
        input: programBytesIdentity(stripped),
        output: programBytesIdentity(bytes),
        receipt,
      },
    }
  }

  const wafflifyPreparation: ProgramPreparation<WafflifyProcessOperation> = {
    kind: wafflifyProcessOperation,
    prepare: processProgram,
    validate(operation, bytes) {
      const receipt = validateWafflifyProcess(operation, bytes)
      assert.equal(
        operation.storeNotes,
        storeNotes,
        "Store note reservation differs from the recipe",
      )
      return definitionLayout(receipt)
    },
    companion: {
      suffix: preparedModuleSuffix,
      render: (base, operation) => preparedReference(base, operation.receipt),
    },
  }

  return { programProfile, preparedInstrumentationImports, wafflifyPreparation }
}
