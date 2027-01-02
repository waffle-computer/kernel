/**
 * Prepares a program with the Wafflify build that can. The runtime rewrites unprepared programs in
 * TypeScript and loads only the companion build, so its module graph must not reach this file.
 * Build tools and tests import it, and the larger driver it names, themselves.
 */
import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import { Cursor } from "../memory/code.js"
import { pages, type WasmPages } from "../memory/platform.js"
import { WAFFLIFY_MAXIMUM_BYTES, wafflifyMemoryBytes } from "../memory/wafflify-limits.js"
import { withWafflifyMemory } from "../memory/wafflify.js"
import { WasmImportKind, WasmSection, WasmValType } from "../memory/wasm-format.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { compileDriver, type DriverFile } from "./compile-driver.js"
import { ContinuationAbi } from "./continuation-abi.js"
import { parsePreparedReceipt, type PreparedReceipt } from "./prepared.js"
import {
  checkInput,
  DRIVER_FUNCTIONS,
  driverMessage,
  driverOutput,
  mib,
  runDriver,
  wafflifyCompanionPages,
  WafflifyMemoryError,
  type Driver,
  type WafflifyPage,
} from "./wafflify.js"

interface PrepareDriver extends Driver {
  process(supervised: boolean, storeNotes: number): number
  synthesize_part(programBytes: number, others: boolean): number
}

interface WafflifyResult {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly receipt: PreparedReceipt
}

/** One call's result and its peak memory: the call's heap never shrinks. */
export interface WafflifyRun extends WafflifyResult {
  readonly memoryBytes: number
}

const PREPARE_FUNCTIONS = DRIVER_FUNCTIONS.concat("process", "synthesize_part")
const PREAMBLE_BYTES = 8
const LIMITS_HAS_MAXIMUM = 1
const encoder = new TextEncoder()
const SUSPEND_MODULE = encoder.encode(ContinuationAbi.imports.intrinsic_module)
const SUSPEND_NAME = encoder.encode(ContinuationAbi.imports.suspend)

class MalformedImports extends Error {}
function malformed(): never {
  throw new MalformedImports()
}

function sameBytes(cursor: Cursor, expected: Uint8Array): boolean {
  const length = cursor.leb()
  const start = cursor.at
  cursor.skip(length)
  if (length !== expected.length) return false
  return expected.every((byte, index) => cursor.bytes[start + index] === byte)
}

function skipLimits(cursor: Cursor): void {
  const flags = cursor.leb()
  cursor.leb()
  if (flags & LIMITS_HAS_MAXIMUM) cursor.leb()
}

function skipValueType(cursor: Cursor): void {
  const type = cursor.byte()
  if (type === WasmValType.Ref || type === WasmValType.RefNull) cursor.leb()
}

function skipImport(cursor: Cursor, kind: number): void {
  if (kind === WasmImportKind.Function) return void cursor.leb()
  if (kind === WasmImportKind.Memory) return skipLimits(cursor)
  if (kind === WasmImportKind.Tag) return void (cursor.byte(), cursor.leb())
  skipValueType(cursor)
  if (kind === WasmImportKind.Table) return skipLimits(cursor)
  if (kind === WasmImportKind.Global) return void cursor.byte()
  malformed()
}

function importSectionSuspends(cursor: Cursor): boolean {
  for (let remaining = cursor.leb(); remaining > 0; remaining--) {
    const module = sameBytes(cursor, SUSPEND_MODULE)
    const name = sameBytes(cursor, SUSPEND_NAME)
    const kind = cursor.byte()
    if (module && name && kind === WasmImportKind.Function) return true
    skipImport(cursor, kind)
  }
  return false
}

/** Whether the module imports the suspend intrinsic, so the tool also runs the fork transform.
 * A malformed module is sized as instrumentation alone; the tool reports what is wrong. */
function importsSuspend(source: Uint8Array): boolean {
  const cursor = new Cursor(source, malformed)
  try {
    cursor.skip(PREAMBLE_BYTES)
    while (cursor.at < source.length) {
      const id = cursor.byte()
      const size = cursor.leb()
      if (id === WasmSection.Import)
        return importSectionSuspends(
          new Cursor(source.subarray(cursor.at, cursor.at + size), malformed),
        )
      cursor.skip(size)
    }
    return false
  } catch (error) {
    if (error instanceof MalformedImports) return false
    throw error
  }
}

/** The memory one call on `source` gets: what preparing it is measured to take. */
export function wafflifyPages(source: Uint8Array): WasmPages {
  checkInput(source)
  const bytes = wafflifyMemoryBytes(source.byteLength, importsSuspend(source))
  if (bytes > WAFFLIFY_MAXIMUM_BYTES)
    throw new WafflifyMemoryError(
      `Wafflify needs ${mib(bytes)} MiB to prepare a ${mib(source.byteLength)} MiB module; ` +
        `its memory holds at most ${mib(WAFFLIFY_MAXIMUM_BYTES)} MiB`,
      source.byteLength,
      bytes,
    )
  return pages(bytes / PAGE_BYTES)
}

function processModule(
  file: DriverFile,
  source: Uint8Array,
  profile: InterruptRewriteProfile,
  maximumPages: WasmPages,
  storeNotes: number,
): WafflifyRun {
  const { driver, buffer, success } = runDriver<PrepareDriver>(
    file,
    PREPARE_FUNCTIONS,
    source,
    maximumPages,
    (d) => d.process(profile === InterruptProfile.Supervised, storeNotes),
  )
  const message = driverMessage(driver, buffer)
  if (!success) throw new WebAssembly.CompileError(message)
  return {
    bytes: driverOutput(driver, buffer),
    receipt: parsePreparedReceipt(JSON.parse(message)),
    memoryBytes: buffer.byteLength,
  }
}

/** Explicit standalone build tool. A page supplies its own ledger before running the tool. */
export async function loadWafflify(
  url = new URL("./wafflify-prepare.wasm", import.meta.url),
  storeNotes = 0,
) {
  const file = await compileDriver(url)
  return (
    source: Uint8Array,
    profile: InterruptRewriteProfile,
    maximumPages: WasmPages = wafflifyPages(source),
  ) => processModule(file, source, profile, maximumPages, storeNotes)
}

const ORDINAL_BYTES = 4
/** For the program build, which writes the modules that forked processes go on in. It names functions
 * by their place in `RewindMap.closures`, and gets the copies of these or, with `others`, of all others. */
export async function loadWafflifyCopies(
  url = new URL("./wafflify-prepare.wasm", import.meta.url),
) {
  const file = await compileDriver(url)
  return (program: Uint8Array, functions: readonly number[], others: boolean) => {
    const input = new Uint8Array(program.length + functions.length * ORDINAL_BYTES)
    input.set(program)
    const list = new DataView(input.buffer, program.length)
    functions.forEach((ordinal, at) => list.setUint32(at * ORDINAL_BYTES, ordinal, true))
    const { driver, buffer, success } = runDriver<PrepareDriver>(
      file,
      PREPARE_FUNCTIONS,
      input,
      wafflifyCompanionPages(input),
      (d) => d.synthesize_part(program.length, others),
    )
    if (!success) throw new WebAssembly.CompileError(driverMessage(driver, buffer))
    return driverOutput(driver, buffer)
  }
}

/** One compilation per cache. A transient load failure leaves the next request free to retry. */
export function pageWafflify({ reservations, url }: Pick<WafflifyPage, "reservations" | "url">) {
  let loaded: ReturnType<typeof loadWafflify> | undefined
  return async (source: Uint8Array, profile: InterruptRewriteProfile) => {
    loaded ??= loadWafflify(url).catch((error) => {
      loaded = undefined
      throw error
    })
    const process = await loaded
    const maximumPages = wafflifyPages(source)
    return withWafflifyMemory(reservations, maximumPages, () =>
      process(source, profile, maximumPages),
    )
  }
}
