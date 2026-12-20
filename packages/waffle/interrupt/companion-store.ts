import type { InterruptRewriteProfile } from "../core/interrupt-profile.js"
import type { WafflifyReservations } from "../memory/wafflify.js"
import { lazyOrdinalsOf, type RewindMap } from "./rewind-map.js"
import { pageCompanionSynthesizer } from "./wafflify.js"

/** Validated continuation metadata retained with an admitted `WebAssembly.Module`. */
export interface ContinuationImageRecord {
  readonly key: string
  readonly outputSha256: string
  readonly profile: InterruptRewriteProfile
  readonly admittedBytes: Uint8Array<ArrayBuffer>
  readonly rewindMap: RewindMap
  readonly lazyOrdinals: readonly number[]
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

interface CachedCompanion {
  readonly module: WebAssembly.Module
  readonly byteLength: number
}

export interface CompanionCacheOptions {
  readonly reservations: WafflifyReservations
  readonly maxEntries?: number
  readonly maxBytes?: number
  readonly driverUrl?: URL
  readonly synthesizeHook?: (
    record: ContinuationImageRecord,
    run: () => Promise<PreparedCompanion>,
  ) => Promise<PreparedCompanion>
}

const DEFAULT_MAX_ENTRIES = 32
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024

/**
 * Per-broker bounded LRU cache of compiled whole-closure companion `WebAssembly.Module`s keyed
 * by `(outputSha256, profile)`. Deduplicates concurrent synthesis and disposes cleanly with the
 * owning runtime.
 */
export class CompanionModuleCache {
  private readonly compiled = new Map<string, CachedCompanion>()
  private readonly pending = new Map<string, Promise<PreparedCompanion>>()
  private readonly synthesize: ReturnType<typeof pageCompanionSynthesizer>
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly synthesizeHook: CompanionCacheOptions["synthesizeHook"]
  private retainedBytes = 0
  private disposed = false

  constructor(options: CompanionCacheOptions) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.synthesizeHook = options.synthesizeHook
    this.synthesize = pageCompanionSynthesizer({
      reservations: options.reservations,
      url: options.driverUrl,
    })
  }

  get size(): number {
    return this.compiled.size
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
   * Synthesize companion Wasm bytes (deduplicated per key), compile and cache the whole-closure
   * `WebAssembly.Module`, and return both bytes (for cold `companionTransfer`) and module.
   */
  prepareWhole(
    module: WebAssembly.Module,
    overrideHook?: CompanionCacheOptions["synthesizeHook"],
  ): Promise<PreparedCompanion> {
    if (this.disposed) return Promise.reject(new Error("companion cache is disposed"))
    const record = imageRecords.get(module)
    if (!record) return Promise.reject(new Error("module has no retained continuation metadata"))
    const inFlight = this.pending.get(record.key)
    if (inFlight) return inFlight
    const run = async (): Promise<PreparedCompanion> => {
      const { bytes } = await this.synthesize(record.admittedBytes)
      if (this.disposed) throw new Error("companion cache disposed during synthesis")
      const compiledModule = await WebAssembly.compile(bytes)
      if (this.disposed) throw new Error("companion cache disposed during compilation")
      this.retain(record.key, compiledModule, bytes.byteLength)
      return { module: compiledModule, bytes }
    }
    const hook = overrideHook ?? this.synthesizeHook
    const work = Promise.resolve()
      .then(() => (hook ? hook(record, run) : run()))
      .finally(() => {
        if (this.pending.get(record.key) === work) this.pending.delete(record.key)
      })
    this.pending.set(record.key, work)
    return work
  }

  /** Return a cached whole-closure companion module or synthesize and cache one on demand. */
  async ensureWholeModule(
    module: WebAssembly.Module,
    overrideHook?: CompanionCacheOptions["synthesizeHook"],
  ): Promise<WebAssembly.Module> {
    const cached = this.getCached(module)
    if (cached) return cached
    const prepared = await this.prepareWhole(module, overrideHook)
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
    this.pending.clear()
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
