import { COMPANION_PREPARE_DEADLINE_MS } from "../core/control/companion-transfer.js"
import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import { Cursor } from "../memory/code.js"
import { pages, type WasmPages } from "../memory/platform.js"
import {
  WAFFLIFY_INITIAL_PAGES,
  WAFFLIFY_MAXIMUM_BYTES,
  WAFFLIFY_MAXIMUM_INPUT_BYTES,
  wafflifyCompanionMemoryBytes,
  wafflifyMemoryBytes,
} from "../memory/wafflify-limits.js"
import { withWafflifyMemory, type WafflifyReservations } from "../memory/wafflify.js"
import { WasmImportKind, WasmSection, WasmValType } from "../memory/wasm-format.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { ContinuationAbi } from "./continuation-abi.js"
import { BoundedPendingSlot, type PendingWaitOptions } from "./pending-work.js"
import { parsePreparedReceipt, type PreparedReceipt } from "./prepared.js"

interface Driver extends WebAssembly.Exports {
  allocate(length: number): number
  process(supervised: boolean): number
  synthesize_companion(): number
  output(): number
  output_len(): number
  message(): number
  message_len(): number
  exhausted(): number
}

export interface CompanionSynthesisRun {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly memoryBytes: number
}

export interface WafflifyResult {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly receipt: PreparedReceipt
}

/** One call's result and its peak memory: the call's heap never shrinks. */
export interface WafflifyRun extends WafflifyResult {
  readonly memoryBytes: number
}

export type CompanionDriverLoader = (
  url?: URL,
  signal?: AbortSignal,
) => ReturnType<typeof loadWafflifyCompanion>

export interface WafflifyPage {
  readonly reservations: WafflifyReservations
  readonly url?: URL
  readonly driverTimeoutMs?: number
  readonly loadCompanion?: CompanionDriverLoader
}

const REFUSED = 0
const PREAMBLE_BYTES = 8
const LIMITS_HAS_MAXIMUM = 1
const MIB = 1024 * 1024
const decoder = new TextDecoder("utf-8", { fatal: true })
const encoder = new TextEncoder()
const SUSPEND_MODULE = encoder.encode(ContinuationAbi.imports.intrinsic_module)
const SUSPEND_NAME = encoder.encode(ContinuationAbi.imports.suspend)

/** The tool's memory cannot hold what preparing this module takes. Start failures report it
 * as ENOMEM. */
export class WafflifyMemoryError extends RangeError {
  override readonly name = "WafflifyMemoryError"
  readonly inputBytes: number
  readonly memoryBytes: number
  constructor(message: string, inputBytes: number, memoryBytes: number, options?: ErrorOptions) {
    super(message, options)
    this.inputBytes = inputBytes
    this.memoryBytes = memoryBytes
  }
}

const mib = (bytes: number) => Math.ceil(bytes / MIB)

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

/** The memory one companion synthesis call on prepared `source` gets. */
function wafflifyCompanionPages(source: Uint8Array): WasmPages {
  checkInput(source)
  const bytes = wafflifyCompanionMemoryBytes(source.byteLength)
  if (bytes > WAFFLIFY_MAXIMUM_BYTES)
    throw new WafflifyMemoryError(
      `Wafflify needs ${mib(bytes)} MiB to synthesize a companion for a ${mib(source.byteLength)} MiB module; ` +
        `its memory holds at most ${mib(WAFFLIFY_MAXIMUM_BYTES)} MiB`,
      source.byteLength,
      bytes,
    )
  return pages(bytes / PAGE_BYTES)
}

/** Runs one driver call, naming a trap that was the heap reaching the call's memory. */
function bounded<T>(driver: Driver, source: Uint8Array, memoryBytes: number, call: () => T): T {
  try {
    return call()
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError) || !driver.exhausted()) throw error
    throw new WafflifyMemoryError(
      `Wafflify used all ${mib(memoryBytes)} MiB it was given to prepare a ` +
        `${mib(source.byteLength)} MiB module`,
      source.byteLength,
      memoryBytes,
      { cause: error },
    )
  }
}

/** The driver's pointers and lengths are wasm32 `usize` values, which reach JavaScript as signed `i32`. */
function unsigned(value: number): number {
  return value >>> 0
}

function view(buffer: ArrayBuffer, pointer: number, length: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buffer, unsigned(pointer), unsigned(length))
}

function checkInput(source: Uint8Array): void {
  if (source.byteLength > WAFFLIFY_MAXIMUM_INPUT_BYTES)
    throw new WebAssembly.CompileError("Wafflify input exceeds the size limit")
}

function runDriver(
  module: WebAssembly.Module,
  source: Uint8Array,
  maximumPages: WasmPages,
  invoke: (driver: Driver) => number,
): { readonly driver: Driver; readonly buffer: ArrayBuffer; readonly success: number } {
  checkInput(source)
  const memory = new WebAssembly.Memory({ initial: WAFFLIFY_INITIAL_PAGES, maximum: maximumPages })
  const driver = new WebAssembly.Instance(module, { env: { memory } }).exports as Driver
  const memoryBytes = maximumPages * PAGE_BYTES
  const offset = bounded(driver, source, memoryBytes, () =>
    unsigned(driver.allocate(source.byteLength)),
  )
  if (offset === REFUSED)
    throw new WebAssembly.CompileError("Wafflify input exceeds the size limit")
  view(memory.buffer, offset, source.byteLength).set(source)
  const success = bounded(driver, source, memoryBytes, () => invoke(driver))
  // Both calls can grow memory and detach the old buffer. No view escapes this invocation.
  return { driver, buffer: memory.buffer, success }
}

function processModule(
  module: WebAssembly.Module,
  source: Uint8Array,
  profile: InterruptRewriteProfile,
  maximumPages: WasmPages,
): WafflifyRun {
  const { driver, buffer, success } = runDriver(module, source, maximumPages, (d) =>
    d.process(profile === InterruptProfile.Supervised),
  )
  const message = decoder.decode(view(buffer, driver.message(), driver.message_len()))
  if (!success) throw new WebAssembly.CompileError(message)
  return {
    bytes: view(buffer, driver.output(), driver.output_len()).slice(),
    receipt: parsePreparedReceipt(JSON.parse(message)),
    memoryBytes: buffer.byteLength,
  }
}

function synthesizeCompanionModule(
  module: WebAssembly.Module,
  source: Uint8Array,
  maximumPages: WasmPages,
): CompanionSynthesisRun {
  const { driver, buffer, success } = runDriver(module, source, maximumPages, (d) =>
    d.synthesize_companion(),
  )
  if (!success) {
    const message = decoder.decode(view(buffer, driver.message(), driver.message_len()))
    throw new WebAssembly.CompileError(message)
  }
  return {
    bytes: view(buffer, driver.output(), driver.output_len()).slice(),
    memoryBytes: buffer.byteLength,
  }
}

async function compile(url: URL, signal?: AbortSignal): Promise<WebAssembly.Module> {
  if (url.protocol !== "file:") return WebAssembly.compileStreaming(fetch(url, { signal }))
  const adapter = "node:fs/promises"
  const files: {
    readFile(url: URL, options?: { signal?: AbortSignal }): Promise<Uint8Array<ArrayBuffer>>
  } = await import(adapter)
  return WebAssembly.compile(await files.readFile(url, { signal }))
}

/** Explicit standalone build tool. A page supplies its own ledger before running the tool. */
export async function loadWafflify(url = new URL("./wafflify.wasm", import.meta.url)) {
  const module = await compile(url)
  return (
    source: Uint8Array,
    profile: InterruptRewriteProfile,
    maximumPages: WasmPages = wafflifyPages(source),
  ) => processModule(module, source, profile, maximumPages)
}

/** Load the packaged driver for on-demand companion synthesis. */
export async function loadWafflifyCompanion(
  url = new URL("./wafflify.wasm", import.meta.url),
  signal?: AbortSignal,
) {
  const module = await compile(url, signal)
  return (source: Uint8Array, maximumPages: WasmPages = wafflifyCompanionPages(source)) =>
    synthesizeCompanionModule(module, source, maximumPages)
}

/** One compilation per cache. A transient load failure leaves the next request free to retry. */
export function pageWafflify({ reservations, url }: WafflifyPage) {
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

export interface PageCompanionSynthesizer {
  synthesize(source: Uint8Array, options?: PendingWaitOptions): Promise<CompanionSynthesisRun>
  dispose(): void
}

/** Lazy page-side whole-closure companion synthesizer backed by `withWafflifyMemory`. */
export function pageCompanionSynthesizer({
  reservations,
  url,
  driverTimeoutMs,
  loadCompanion = loadWafflifyCompanion,
}: WafflifyPage): PageCompanionSynthesizer {
  const defaultLifetimeMs = driverTimeoutMs ?? COMPANION_PREPARE_DEADLINE_MS
  const driverSlot = new BoundedPendingSlot<Awaited<ReturnType<typeof loadWafflifyCompanion>>>()
  let resolved: Awaited<ReturnType<typeof loadWafflifyCompanion>> | undefined
  return {
    async synthesize(
      source: Uint8Array,
      options?: PendingWaitOptions,
    ): Promise<CompanionSynthesisRun> {
      const synthesize =
        resolved ??
        (await driverSlot.run(
          (signal) => loadCompanion(url, signal),
          {
            signal: options?.signal,
            deadlineMs: options?.deadlineMs,
            defaultLifetimeMs,
            label: "companion driver load",
          },
          (loaded) => {
            resolved ??= loaded
          },
        ))
      if (options?.signal?.aborted) throw new Error("companion synthesis cancelled")
      const maximumPages = wafflifyCompanionPages(source)
      return withWafflifyMemory(reservations, maximumPages, () => synthesize(source, maximumPages))
    },
    dispose() {
      driverSlot.dispose("companion driver load")
    },
  }
}
