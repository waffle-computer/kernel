import {
  COMPANION_DOWNLOAD_LIMIT_MS,
  COMPANION_PREPARE_DEADLINE_MS,
} from "../core/control/companion-transfer.js"
import { RuntimeFileError } from "../core/control/runtime-file-error.js"
import { pages, type WasmPages } from "../memory/platform.js"
import {
  WAFFLIFY_INITIAL_PAGES,
  WAFFLIFY_MAXIMUM_BYTES,
  WAFFLIFY_MAXIMUM_INPUT_BYTES,
  wafflifyCompanionMemoryBytes,
} from "../memory/wafflify-limits.js"
import { withWafflifyMemory, type WafflifyReservations } from "../memory/wafflify.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import {
  compileDriver,
  DownloadTimeout,
  instantiateDriver,
  type DriverFile,
  type DriverRequest,
} from "./compile-driver.js"
import { BoundedPendingSlot, type PendingWaitOptions } from "./pending-work.js"

export interface Driver extends WebAssembly.Exports {
  allocate(length: number): number
  output(): number
  output_len(): number
  message(): number
  message_len(): number
  exhausted(): number
}

interface CompanionDriver extends Driver {
  synthesize_companion(): number
}

/** The functions of `Driver`, which both driver builds export. */
export const DRIVER_FUNCTIONS: readonly string[] = [
  "allocate",
  "output",
  "output_len",
  "message",
  "message_len",
  "exhausted",
]
const COMPANION_FUNCTIONS = DRIVER_FUNCTIONS.concat("synthesize_companion")

export interface CompanionSynthesisRun {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly memoryBytes: number
}

export type CompanionDriverLoader = (
  url?: URL,
  request?: DriverRequest,
) => ReturnType<typeof loadWafflifyCompanion>

/** Calls `expire` after `ms` and returns what cancels that: a timer, unless a test picks the moment. */
export type StartTimer = (expire: () => void, ms: number) => () => void

export const startHostTimer: StartTimer = (expire, ms) => {
  const timer = setTimeout(expire, ms)
  return () => clearTimeout(timer)
}

export interface WafflifyPage {
  readonly reservations: WafflifyReservations
  readonly url?: URL
  readonly driverTimeoutMs?: number
  readonly loadCompanion?: CompanionDriverLoader
  readonly startDownloadLimit?: StartTimer
  /** Hears once about each download that failed, however many forks waited for it. */
  readonly report?: (error: RuntimeFileError) => void
}

const REFUSED = 0
const MIB = 1024 * 1024
const decoder = new TextDecoder("utf-8", { fatal: true })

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

export const mib = (bytes: number) => Math.ceil(bytes / MIB)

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

export function checkInput(source: Uint8Array): void {
  if (source.byteLength > WAFFLIFY_MAXIMUM_INPUT_BYTES)
    throw new WebAssembly.CompileError("Wafflify input exceeds the size limit")
}

/** The driver's UTF-8 message: a receipt, or why it refused the module. */
export function driverMessage(driver: Driver, buffer: ArrayBuffer): string {
  return decoder.decode(view(buffer, driver.message(), driver.message_len()))
}

/** A copy of the module the driver wrote. */
export function driverOutput(driver: Driver, buffer: ArrayBuffer): Uint8Array<ArrayBuffer> {
  return view(buffer, driver.output(), driver.output_len()).slice()
}

/** Runs one call on a fresh instance of either driver build. */
export function runDriver<D extends Driver>(
  file: DriverFile,
  required: readonly string[],
  source: Uint8Array,
  maximumPages: WasmPages,
  invoke: (driver: D) => number,
): { readonly driver: D; readonly buffer: ArrayBuffer; readonly success: number } {
  checkInput(source)
  const memory = new WebAssembly.Memory({ initial: WAFFLIFY_INITIAL_PAGES, maximum: maximumPages })
  const driver = instantiateDriver(file, memory, required) as D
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

function synthesizeCompanionModule(
  file: DriverFile,
  source: Uint8Array,
  maximumPages: WasmPages,
): CompanionSynthesisRun {
  const { driver, buffer, success } = runDriver<CompanionDriver>(
    file,
    COMPANION_FUNCTIONS,
    source,
    maximumPages,
    (d) => d.synthesize_companion(),
  )
  if (!success) throw new WebAssembly.CompileError(driverMessage(driver, buffer))
  return {
    bytes: driverOutput(driver, buffer),
    memoryBytes: buffer.byteLength,
  }
}

/** Throws a `RuntimeFileError` when the file is some other module. */
export function checkCompanionDriver(file: DriverFile): void {
  // The driver takes no memory without a maximum. To begin it needs no more than this.
  const memory = new WebAssembly.Memory({
    initial: WAFFLIFY_INITIAL_PAGES,
    maximum: WAFFLIFY_INITIAL_PAGES,
  })
  instantiateDriver(file, memory, COMPANION_FUNCTIONS)
}

/** Companion synthesis with a file that is already here. */
export const synthesizerOf =
  (file: DriverFile) =>
  (source: Uint8Array, maximumPages: WasmPages = wafflifyCompanionPages(source)) =>
    synthesizeCompanionModule(file, source, maximumPages)

/** Load the companion build, the only one a page needs, for on-demand synthesis. */
export async function loadWafflifyCompanion(
  url = new URL("./wafflify.wasm", import.meta.url),
  request?: DriverRequest,
) {
  return synthesizerOf(await compileDriver(url, request))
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
  startDownloadLimit = startHostTimer,
  report,
}: WafflifyPage): PageCompanionSynthesizer {
  const defaultLifetimeMs = driverTimeoutMs ?? COMPANION_PREPARE_DEADLINE_MS
  const driverSlot = new BoundedPendingSlot<Awaited<ReturnType<typeof loadWafflifyCompanion>>>()
  let resolved: Awaited<ReturnType<typeof loadWafflifyCompanion>> | undefined
  let bypassCache = false
  const failed = (error: RuntimeFileError) => {
    bypassCache = true
    report?.(error)
  }
  /** `waiters` aborts once nobody waits for the driver any more, which is no failure. */
  const load = async (waiters: AbortSignal) => {
    waiters.throwIfAborted()
    const download = new AbortController()
    waiters.addEventListener("abort", () => download.abort(waiters.reason), { once: true })
    const stopLimit = startDownloadLimit(
      () => download.abort(new DownloadTimeout(COMPANION_DOWNLOAD_LIMIT_MS)),
      COMPANION_DOWNLOAD_LIMIT_MS,
    )
    try {
      return await loadCompanion(url, { signal: download.signal, bypassCache })
    } catch (error) {
      if (error instanceof RuntimeFileError) failed(error)
      throw error
    } finally {
      stopLimit()
    }
  }
  /** Needs no program, so whoever asks first can start the download. */
  const driver = async (options?: PendingWaitOptions) =>
    resolved ??
    driverSlot.run(
      load,
      {
        signal: options?.signal,
        deadlineMs: options?.deadlineMs,
        defaultLifetimeMs,
        label: "companion driver load",
      },
      (loaded) => {
        resolved ??= loaded
      },
    )
  return {
    async synthesize(
      source: Uint8Array,
      options?: PendingWaitOptions,
    ): Promise<CompanionSynthesisRun> {
      const synthesize = await driver(options)
      if (options?.signal?.aborted) throw new Error("companion synthesis cancelled")
      const maximumPages = wafflifyCompanionPages(source)
      const run = () => synthesize(source, maximumPages)
      try {
        return withWafflifyMemory(reservations, maximumPages, run)
      } catch (error) {
        // Its first use showed that the file is not the driver. Forks that waited for the same
        // download all fail here, and only the first finds it still kept.
        if (error instanceof RuntimeFileError && resolved === synthesize) {
          resolved = undefined
          failed(error)
        }
        throw error
      }
    },
    dispose() {
      driverSlot.dispose("companion driver load")
    },
  }
}
