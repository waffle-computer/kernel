// Prepared programs: bytes the build already ran through `wafflify process`, with its receipt.
// For a module without the fork intrinsic the tool's output equals the TypeScript rewriter's byte
// for byte (crates/wafflify/tests/interrupt_differential.rs), so these fixtures prepare with the
// rewriter. The fork-profile receipt is tested against the tool itself, in the crate's job.
import { expect, test } from "bun:test"
import { defaultLauncherAbiSummary } from "../core/wasi/preview1-abi-summary.js"
import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import { sha256Hex } from "../interrupt/admitted-store.js"
import type { FunctionRun } from "../interrupt/functions.js"
import {
  admittedModuleDiagnostics,
  compileInterruptibleOwned,
} from "../interrupt/loader-internal.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { readPreparedReceipt } from "../core/wasi/prepared-receipt.js"
import { WAFFLIFY_REVISION, type PreparedReceipt } from "../interrupt/prepared.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import { bindSymbolSidecar, type WasmSymbolSidecar } from "../interrupt/symbols.js"
import { inspectThreadSource, moduleMemoryDeclarations } from "../memory/declarations.js"
import { WasmImportKind, WasmSection } from "../memory/wasm-format.js"
import { ExecutableFormatError } from "../proc/start-failure.js"
import { wasiCat } from "./fixtures/wasi-cat.js"

async function identity(bytes: Uint8Array<ArrayBuffer>) {
  return { bytes: bytes.byteLength, sha256: await sha256Hex(bytes) }
}

/** The rewrite path's function map for `source`, read from its recorded diagnostics. */
async function rewrittenFunctions(
  source: Uint8Array<ArrayBuffer>,
  profile: InterruptRewriteProfile,
): Promise<readonly FunctionRun[]> {
  const module = await compileInterruptibleOwned(source, profile, { symbolDiagnostics: true })
  return admittedModuleDiagnostics(module)!.functions
}

async function prepare(
  source: Uint8Array<ArrayBuffer>,
  profile: InterruptRewriteProfile = InterruptProfile.Ordinary,
) {
  const bytes = rewriteInterrupts(source, { profile })
  const receipt: PreparedReceipt = {
    revision: WAFFLIFY_REVISION,
    source: await identity(source),
    output: await identity(bytes),
    profile,
    fork: null,
    functions: await rewrittenFunctions(source, profile),
  }
  return { bytes, receipt }
}

const resolveProfile = (snapshot: Uint8Array<ArrayBuffer>) =>
  inspectThreadSource(snapshot) ? InterruptProfile.Supervised : InterruptProfile.Ordinary

test("the prepared path records every loader fact the rewrite path records", async () => {
  const source = wasiCat()
  const { bytes, receipt } = await prepare(source)
  const rewritten = await compileInterruptibleOwned(source, InterruptProfile.Ordinary)
  const prepared = await compileInterruptibleOwned(bytes, resolveProfile, {
    prepared: receipt,
  })
  expect(prepared).not.toBe(rewritten)
  expect(defaultLauncherAbiSummary(prepared)).toEqual(defaultLauncherAbiSummary(rewritten)!)
  expect(moduleMemoryDeclarations(prepared)).toEqual(moduleMemoryDeclarations(rewritten)!)
  // The in-page cache holds the prepared module under its own key.
  const again = await compileInterruptibleOwned(bytes, resolveProfile, { prepared: receipt })
  expect(again).toBe(prepared)
})

/** A module whose one immutable `i32` global is exported as the fork ABI global, as a
 * fork-transformed module's is. */
function forkExporting(): Uint8Array<ArrayBuffer> {
  const name = Array.from(new TextEncoder().encode(ContinuationAbi.exports.abi_global))
  // An export names its kind with the same codes an import does.
  const exportEntry = [1, name.length].concat(name, [WasmImportKind.Global, 0])
  return new Uint8Array(
    [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
      [WasmSection.Global, 6, 1, 0x7f, 0, 0x41, 0, 0x0b],
      [WasmSection.Export, exportEntry.length],
      exportEntry,
    ),
  )
}

test("a receipt is no proof of instrumentation: uninstrumented bytes are ENOEXEC", async () => {
  const source = wasiCat()
  const { receipt } = await prepare(source)
  // The receipt describes the plain bytes exactly; their missing interrupt imports refuse them.
  const plain = { ...receipt, output: await identity(source) }
  const compiling = compileInterruptibleOwned(source, resolveProfile, { prepared: plain })
  await expect(compiling).rejects.toBeInstanceOf(ExecutableFormatError)
  await expect(compiling).rejects.toThrow(/lacks the interrupt imports/)
})

test("a fork ABI global requires the fork profile and the complete continuation interface", async () => {
  const { bytes, receipt } = await prepare(forkExporting())
  const unforked = compileInterruptibleOwned(bytes, resolveProfile, { prepared: receipt })
  await expect(unforked).rejects.toBeInstanceOf(ExecutableFormatError)
  await expect(unforked).rejects.toThrow(/fork profile does not match/)
  const forked = { ...receipt, fork: ContinuationAbi.fork_profile }
  await expect(
    compileInterruptibleOwned(bytes, resolveProfile, { prepared: forked }),
  ).rejects.toBeInstanceOf(ExecutableFormatError)
})

test("a receipt from another tool revision names the rebuild", async () => {
  const { bytes, receipt } = await prepare(wasiCat())
  for (const revision of [WAFFLIFY_REVISION - 1, WAFFLIFY_REVISION + 1]) {
    const stale = { ...receipt, revision }
    expect(() => readPreparedReceipt(stale)).toThrow(TypeError)
    expect(() => readPreparedReceipt(stale)).toThrow(
      `wafflify revision ${revision}; this runtime loads revision ${WAFFLIFY_REVISION}`,
    )
    const compiling = compileInterruptibleOwned(bytes, resolveProfile, { prepared: stale })
    await expect(compiling).rejects.toBeInstanceOf(ExecutableFormatError)
    await expect(compiling).rejects.toThrow(/Rebuild the program package/)
  }
})

test("a symbol sidecar binds to a prepared module through its receipt", async () => {
  const source = wasiCat()
  const { bytes, receipt } = await prepare(source)
  const module = await compileInterruptibleOwned(bytes, resolveProfile, {
    prepared: receipt,
    symbolDiagnostics: true,
  })
  const facts = admittedModuleDiagnostics(module)!
  expect(facts.sourceSha256).toBe(receipt.source.sha256)
  expect(facts.admittedSha256).toBe(receipt.output.sha256)
  expect(facts.functions).toEqual(receipt.functions)
  const [[output, first, count]] = receipt.functions as [FunctionRun]
  const sidecar: WasmSymbolSidecar = {
    version: 1,
    source: receipt.source,
    named: receipt.source,
    importedFunctions: first,
    names: Array.from({ length: count }, (_, index) => `f${index}`),
  }
  const table = bindSymbolSidecar(facts, sidecar)!
  expect(table.lookup(output)).toBe("f0")
  expect(table.lookup(output + count - 1)).toBe(`f${count - 1}`)
  expect(table.lookup(output - 1)).toBeUndefined()
  expect(table.lookup(output + count)).toBeUndefined()
  // A sidecar made from other source bytes, or for other definitions, doesn't bind.
  const otherSource = { ...sidecar, source: { ...sidecar.source, sha256: "b".repeat(64) } }
  expect(bindSymbolSidecar(facts, otherSource)).toBeUndefined()
  expect(bindSymbolSidecar(facts, { ...sidecar, names: sidecar.names.slice(1) })).toBeUndefined()
  expect(bindSymbolSidecar(facts, { ...sidecar, importedFunctions: first + 1 })).toBeUndefined()
})

test("a function map with rewind copies names each copy after its source", () => {
  // Source: two imports, then three definitions. The tool dropped one import, so the
  // definitions sit one lower, and appended copies of the second and third after a helper.
  const functions: readonly FunctionRun[] = [
    [1, 2, 3],
    [5, 3, 2],
  ]
  const sidecar: WasmSymbolSidecar = {
    version: 1,
    source: { bytes: 1, sha256: "c".repeat(64) },
    named: { bytes: 1, sha256: "c".repeat(64) },
    importedFunctions: 2,
    names: ["main", "work", null],
  }
  const facts = {
    sourceSha256: sidecar.source.sha256,
    admittedSha256: "d".repeat(64),
    profile: InterruptProfile.Ordinary,
    functions,
    nonce: "w_0",
  }
  const table = bindSymbolSidecar(facts, sidecar)!
  expect([0, 1, 2, 3, 4, 5, 6, 7].map((index) => table.lookup(index))).toEqual([
    undefined,
    "main",
    "work",
    undefined,
    undefined,
    "work",
    undefined,
    undefined,
  ])
  // Every source definition must be covered: a map missing the first one doesn't bind.
  expect(bindSymbolSidecar({ ...facts, functions: [[1, 3, 2]] }, sidecar)).toBeUndefined()
})

const changes = <T>(values: T[], later: T) => {
  let seen = false
  return new Proxy(values, {
    get(target, key, receiver) {
      if (key !== "0") return Reflect.get(target, key, receiver)
      if (seen) return later
      seen = true
      return target[0]
    },
  })
}

test("a receipt keeps the function indices and copy addresses it checked", async () => {
  const { receipt } = await prepare(wasiCat())
  const copy = "https://example.org/copy.wasm"
  const functions = [changes([0, 0, 1], 2)]
  const parsed = readPreparedReceipt({ ...receipt, functions, copies: changes([copy], "relative") })
  expect(parsed.functions).toEqual([[0, 0, 1]])
  expect(parsed.copies).toEqual([copy])
})
