import { COMPANION_PREPARE_DEADLINE_MS } from "../core/control/companion-transfer.js"
import type { InterruptRewriteProfile } from "../core/interrupt-profile.js"
import type { WafflifyReservations } from "../memory/wafflify.js"
import type { ActiveDataRange } from "../memory/active-data.js"
import { BoundedPendingSlot, type PendingWaitOptions } from "./pending-work.js"
import { lazyOrdinalsOf, type RewindMap } from "./rewind-map.js"
import {
  pageCompanionSynthesizer,
  type CompanionDriverLoader,
  type PageCompanionSynthesizer,
  type StartTimer,
} from "./wafflify.js"

/** Validated continuation metadata retained with an admitted `WebAssembly.Module`. */
export interface ContinuationImageRecord {
  readonly key: string
  readonly outputSha256: string
  readonly profile: InterruptRewriteProfile
  readonly admittedBytes: Uint8Array<ArrayBuffer>
  readonly rewindMap: RewindMap
  readonly lazyOrdinals: readonly number[]
  /** Memory a fresh instance's data segments cover. Absent when it is not known. */
  readonly activeData: ActiveDataRange | undefined
}

/** Pin handle keeping a continuation image's admitted bytes alive while a process uses it. */
export interface ContinuationImagePin {
  readonly record: ContinuationImageRecord
  release(): void
}

const imageRecords = new WeakMap<WebAssembly.Module, ContinuationImageRecord>()
const pinnedCounts = new Map<ContinuationImageRecord, number>()

function continuationCacheKey(outputSha256: string, profile: InterruptRewriteProfile): string {
  return `${outputSha256}:${profile}`
}

/** Record validated continuation bytes and decoded `wafflify.rewind_map` for `module`. */
export function recordContinuationImage(
  module: WebAssembly.Module,
  outputSha256: string,
  profile: InterruptRewriteProfile,
  admittedBytes: Uint8Array<ArrayBuffer>,
  rewindMap: RewindMap,
  activeData: ActiveDataRange | undefined,
): ContinuationImageRecord {
  const existing = imageRecords.get(module)
  if (existing) return existing
  const record: ContinuationImageRecord = Object.freeze({
    key: continuationCacheKey(outputSha256, profile),
    outputSha256,
    profile,
    admittedBytes,
    rewindMap,
    lazyOrdinals: lazyOrdinalsOf(rewindMap),
    activeData,
  })
  imageRecords.set(module, record)
  return record
}

/** Look up validated continuation metadata for `module`, if admitted as ABI 2 continuation. */
export function continuationImageOf(
  module: WebAssembly.Module,
): ContinuationImageRecord | undefined {
  return imageRecords.get(module)
}

/**
 * Pin a continuation module's admitted bytes by refcount while a live process uses the image,
 * preventing eviction from releasing bytes needed for later fork synthesis.
 */
export function pinContinuationImage(module: WebAssembly.Module): ContinuationImagePin | undefined {
  const record = imageRecords.get(module)
  if (!record) return undefined
  pinnedCounts.set(record, (pinnedCounts.get(record) ?? 0) + 1)
  let released = false
  return {
    record,
    release() {
      if (released) return
      released = true
      const next = (pinnedCounts.get(record) ?? 1) - 1
      if (next <= 0) pinnedCounts.delete(record)
      else pinnedCounts.set(record, next)
    },
  }
}

/** Current live process pin count for `module` (used for lifecycle verification). */
export function continuationPinCount(module: WebAssembly.Module): number {
  const record = imageRecords.get(module)
  return record ? (pinnedCounts.get(record) ?? 0) : 0
}

export interface PreparedCompanion {
  readonly module: WebAssembly.Module
  readonly bytes: Uint8Array<ArrayBuffer>
}

/**
 * The browser refused a companion that Wafflify built. No other check of a companion runs in a
 * page, so this is how a bug in Wafflify shows up. The program's next `fork` fails the same way.
 */
export class CompanionRefusedError extends Error {
  override readonly name = "CompanionRefusedError"
  constructor(cause: WebAssembly.CompileError) {
    super(`fork: the browser refused the companion Wafflify built: ${cause.message}`, { cause })
  }
}

interface CachedCompanion {
  readonly module: WebAssembly.Module
  readonly byteLength: number
}

export interface CompanionCacheOptions {
  readonly reservations: WafflifyReservations
  readonly maxEntries?: number
  readonly maxBytes?: number
  readonly pendingLifetimeMs?: number
  readonly driverUrl?: URL
  readonly loadCompanion?: CompanionDriverLoader
  readonly startDownloadLimit?: StartTimer
  /** Hears once about each failed download and refused companion, however many forks waited. */
  readonly report?: (error: Error) => void
  readonly synthesizeHook?: (
    record: ContinuationImageRecord,
    run: () => Promise<PreparedCompanion>,
  ) => Promise<PreparedCompanion>
}

export interface PrepareCompanionOptions extends PendingWaitOptions {
  readonly hook?: CompanionCacheOptions["synthesizeHook"]
}

const DEFAULT_MAX_ENTRIES = 32
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024

/**
 * Per-broker bounded LRU cache of compiled whole-closure companion `WebAssembly.Module`s keyed
 * by `(outputSha256, profile)`. Deduplicates concurrent synthesis under a bounded lifetime,
 * detaches cancelled/timed-out waiters, allows a fresh producer after expiry, and guards late
 * completion against overwriting newer work.
 */
export class CompanionModuleCache {
  private readonly compiled = new Map<string, CachedCompanion>()
  private readonly pending = new Map<string, BoundedPendingSlot<PreparedCompanion>>()
  private readonly synthesizer: PageCompanionSynthesizer
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly pendingLifetimeMs: number
  private readonly synthesizeHook: CompanionCacheOptions["synthesizeHook"]
  private readonly report: CompanionCacheOptions["report"]
  private retainedBytes = 0
  private disposed = false

  constructor(options: CompanionCacheOptions) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.pendingLifetimeMs = options.pendingLifetimeMs ?? COMPANION_PREPARE_DEADLINE_MS
    this.synthesizeHook = options.synthesizeHook
    this.report = options.report
    this.synthesizer = pageCompanionSynthesizer({
      reservations: options.reservations,
      url: options.driverUrl,
      driverTimeoutMs: this.pendingLifetimeMs,
      loadCompanion: options.loadCompanion,
      startDownloadLimit: options.startDownloadLimit,
      report: options.report,
    })
  }

  get size(): number {
    return this.compiled.size
  }

  get pendingSize(): number {
    return this.pending.size
  }

  /** Return the cached compiled whole-closure companion module, refreshing LRU recency. */
  getCached(module: WebAssembly.Module): WebAssembly.Module | undefined {
    if (this.disposed) return undefined
    const record = imageRecords.get(module)
    if (!record || record.lazyOrdinals.length === 0) return undefined
    const entry = this.compiled.get(record.key)
    if (!entry) return undefined
    this.compiled.delete(record.key)
    this.compiled.set(record.key, entry)
    return entry.module
  }

  /**
   * Synthesize companion Wasm bytes (deduplicated per key under a bounded lifetime), compile and
   * cache the whole-closure `WebAssembly.Module`, and return both bytes and module.
   */
  prepareWhole(
    module: WebAssembly.Module,
    options?: PrepareCompanionOptions,
  ): Promise<PreparedCompanion> {
    if (this.disposed) return Promise.reject(new Error("companion cache is disposed"))
    if (options?.signal?.aborted)
      return Promise.reject(new Error("companion preparation cancelled"))
    const record = imageRecords.get(module)
    if (!record) return Promise.reject(new Error("module has no retained continuation metadata"))
    const key = record.key
    let slot = this.pending.get(key)
    if (!slot) {
      slot = new BoundedPendingSlot<PreparedCompanion>()
      this.pending.set(key, slot)
    }
    const hook = options?.hook ?? this.synthesizeHook
    const lifetimeMs = options?.deadlineMs ?? this.pendingLifetimeMs
    const currentSlot = slot
    const start = (producerSignal: AbortSignal, isCurrent: () => boolean) => {
      const run = () => this.synthesizeAndCompile(record, producerSignal, lifetimeMs, isCurrent)
      return hook ? hook(record, run) : run()
    }
    return currentSlot.run(
      start,
      {
        signal: options?.signal,
        deadlineMs: options?.deadlineMs,
        defaultLifetimeMs: this.pendingLifetimeMs,
        label: "companion preparation",
        onIdle: () => {
          if (this.pending.get(key) === currentSlot && !currentSlot.hasActive) {
            this.pending.delete(key)
          }
        },
      },
      (prepared) => {
        this.retain(key, prepared.module, prepared.bytes.byteLength)
      },
    )
  }

  private async synthesizeAndCompile(
    record: ContinuationImageRecord,
    signal: AbortSignal,
    lifetimeMs: number,
    isCurrent: () => boolean,
  ): Promise<PreparedCompanion> {
    const { bytes } = await this.synthesizer.synthesize(record.admittedBytes, {
      signal,
      deadlineMs: lifetimeMs,
    })
    if (this.disposed || !isCurrent()) {
      throw new Error("companion synthesis superseded before compilation")
    }
    const compiled = await this.compile(bytes)
    if (this.disposed || !isCurrent()) {
      throw new Error("companion synthesis superseded during compilation")
    }
    if (compiled instanceof CompanionRefusedError) {
      this.report?.(compiled)
      throw compiled
    }
    return { module: compiled, bytes }
  }

  /** The browser's check of the companion is the only one in a page. */
  private async compile(
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<WebAssembly.Module | CompanionRefusedError> {
    try {
      return await WebAssembly.compile(bytes)
    } catch (cause) {
      if (!(cause instanceof WebAssembly.CompileError)) throw cause
      return new CompanionRefusedError(cause)
    }
  }

  /** Return a cached whole-closure companion module or synthesize and cache one on demand. */
  async ensureWholeModule(
    module: WebAssembly.Module,
    options?: PrepareCompanionOptions,
  ): Promise<WebAssembly.Module> {
    const cached = this.getCached(module)
    if (cached) return cached
    const prepared = await this.prepareWhole(module, options)
    return prepared.module
  }

  /** Evict one key or every cached compiled companion module (retaining live image pins). */
  evict(key?: string): void {
    if (key === undefined) {
      this.compiled.clear()
      this.retainedBytes = 0
      return
    }
    const entry = this.compiled.get(key)
    if (!entry) return
    this.compiled.delete(key)
    this.retainedBytes -= entry.byteLength
  }

  dispose(): void {
    this.disposed = true
    this.compiled.clear()
    for (const slot of this.pending.values()) slot.dispose("companion preparation")
    this.pending.clear()
    this.synthesizer.dispose()
    this.retainedBytes = 0
  }

  private retain(key: string, module: WebAssembly.Module, byteLength: number): void {
    if (this.disposed || byteLength > this.maxBytes) return
    const existing = this.compiled.get(key)
    if (existing) {
      this.compiled.delete(key)
      this.retainedBytes -= existing.byteLength
    }
    this.compiled.set(key, { module, byteLength })
    this.retainedBytes += byteLength
    this.trim()
  }

  private trim(): void {
    for (const [key, entry] of this.compiled) {
      if (this.compiled.size <= this.maxEntries && this.retainedBytes <= this.maxBytes) break
      this.compiled.delete(key)
      this.retainedBytes -= entry.byteLength
    }
  }
}
