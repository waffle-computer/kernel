import {
  INTERRUPT_INTERVAL,
  INTERRUPT_POLICY,
  INTERRUPT_REWRITER_REVISION,
} from "./rewriter-internal.js"
import { InterruptProfile, type InterruptRewriteProfile } from "../core/interrupt-profile.js"
import { WAFFLIFY_REVISION, parsePreparedReceipt, type PreparedReceipt } from "./prepared.js"
import { WAFFLIFY_MAXIMUM_INPUT_BYTES } from "../memory/wafflify-limits.js"
import { DEADLINE_LATE, hostTimer, withDeadline, type StartTimer } from "./deadline.js"

export { INTERRUPT_INTERVAL, INTERRUPT_POLICY }
export const ADMITTED_CACHE_PREFIX = "waffle-admitted:"
export const ADMITTED_DIGEST_HEADER = "x-waffle-admitted-sha256"
export const RECEIPT_HEADER = "x-waffle-prepared-receipt"
export const RECEIPT_DIGEST_HEADER = "x-waffle-prepared-receipt-sha256"
/** An entry holds the largest module the tool reads, and the store two of them. */
export const ADMITTED_STORE_LIMITS = Object.freeze({
  maxEntries: 32,
  maxEntryBytes: WAFFLIFY_MAXIMUM_INPUT_BYTES,
  maxTotalBytes: 2 * WAFFLIFY_MAXIMUM_INPUT_BYTES,
})
const MIB = 1024 * 1024
/** Below this size some browser prepares a program again as fast as it finds the stored one. A lookup
 * on a healthy disk takes about 1 ms in Chromium and 60 in Firefox. */
const MINIMUM_SOURCE_BYTES = 4 * MIB
/** About what preparing one MiB costs on a desktop: 12 to 14 ms in Chromium, 15 to 19 in WebKit and
 * 24 to 29 in Firefox. */
const WAIT_MS_PER_MIB = 20
/** Bytes that writes may hold together. One write alone may be larger. */
const MAX_WRITING_BYTES = 64 * MIB
/** How long a write keeps its bytes while the browser has not opened the cache. */
const WRITE_OPEN_LIMIT_MS = 10_000
type StoreLimits = { readonly [Key in keyof typeof ADMITTED_STORE_LIMITS]: number }

export function interruptTransformId(
  limits: StoreLimits = ADMITTED_STORE_LIMITS,
  profile: InterruptRewriteProfile = InterruptProfile.Ordinary,
): string {
  return `interrupt-r${INTERRUPT_REWRITER_REVISION}-${INTERRUPT_POLICY}-${INTERRUPT_INTERVAL}-${profile}-e${limits.maxEntries}-b${limits.maxEntryBytes}-t${limits.maxTotalBytes}`
}

export interface AdmittedSource {
  readonly hash: string
  readonly profile: InterruptRewriteProfile
  readonly wafflify?: boolean
}

export interface AdmittedEntry {
  readonly response: Response
  readonly admittedSha256: string
}

/** Trusted app cache only. Body hashes detect corruption, not a same-origin forger who can
 * replace both bytes and metadata. The fatal import rejects accidentally stored raw source;
 * it does not prove instrumentation or the source-to-output mapping. Both trust the app writer.
 * No guest or process authority belongs in this store.
 */
export interface AdmittedModuleStore {
  /** How long a start may wait for a program of this size. At 0 the program is never stored. */
  waitMs(sourceBytes: number): number
  open(source: AdmittedSource): Promise<AdmittedEntry | undefined>
  /** Replaces the program's entry, damaged or not. */
  put(
    source: AdmittedSource,
    admitted: Uint8Array<ArrayBuffer>,
    receipt?: PreparedReceipt,
  ): Promise<void>
}

export function programTime(): number | undefined {
  try {
    return performance.now()
  } catch {
    return undefined
  }
}

export function programStage(
  stage: string,
  start: number | undefined,
  detail: object,
  end?: number,
): void {
  if (start === undefined) return
  try {
    const finished = end ?? programTime()
    if (finished === undefined) return
    performance.measure(`waffle:program:${stage}`, { start, end: finished, detail })
  } catch {
    // Diagnostics must never replace a loader result or failure.
  }
}

export function storeError(
  operation: string,
  start: number | undefined,
  error: unknown,
  bytes = 0,
): void {
  programStage("store-error", start, { bytes, operation, error: typeof error })
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** No longer than preparing the program again would take. */
export function storeWaitMs(sourceBytes: number): number {
  if (sourceBytes < MINIMUM_SOURCE_BYTES) return 0
  return Math.ceil((sourceBytes / MIB) * WAIT_MS_PER_MIB)
}

export function admittedKey(
  origin: string,
  source: AdmittedSource,
  limits: StoreLimits = ADMITTED_STORE_LIMITS,
): string {
  const transform = interruptTransformId(limits, source.profile)
  const path = source.wafflify ? `wafflify-r${WAFFLIFY_REVISION}/` : ""
  return `${origin}/__waffle/admitted/${transform}/${path}${source.hash}.wasm`
}

// The body hash cannot detect a damaged but still well-formed symbol map.
export async function storedReceipt(response: Response): Promise<PreparedReceipt> {
  const text = response.headers.get(RECEIPT_HEADER)
  const expected = response.headers.get(RECEIPT_DIGEST_HEADER)
  if (!text || !expected || (await sha256Hex(new TextEncoder().encode(text))) !== expected)
    throw new Error("Missing or corrupt Wafflify receipt")
  return parsePreparedReceipt(JSON.parse(text))
}

function entrySize(response: Response, limits: StoreLimits): number | undefined {
  const text = response.headers.get("content-length")
  if (!text || !/^[1-9][0-9]*$/.test(text)) return undefined
  const size = Number(text)
  return Number.isSafeInteger(size) && size <= limits.maxEntryBytes ? size : undefined
}

function admittedEntry(response: Response, limits: StoreLimits): AdmittedEntry | undefined {
  const digest = response.headers.get(ADMITTED_DIGEST_HEADER)
  if (!digest || !/^[a-f0-9]{64}$/.test(digest)) return undefined
  if (entrySize(response, limits) === undefined) return undefined
  if (response.headers.get("content-type") !== "application/wasm") return undefined
  if (response.headers.has("content-encoding")) return undefined
  return { response, admittedSha256: digest }
}

async function entryResponse(
  admitted: Uint8Array<ArrayBuffer>,
  receipt: PreparedReceipt | undefined,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/wasm",
    "content-length": String(admitted.byteLength),
    [ADMITTED_DIGEST_HEADER]: receipt?.output.sha256 ?? (await sha256Hex(admitted)),
  }
  if (receipt) {
    const text = JSON.stringify(receipt)
    headers[RECEIPT_HEADER] = text
    headers[RECEIPT_DIGEST_HEADER] = await sha256Hex(new TextEncoder().encode(text))
  }
  return new Response(admitted, { headers })
}

/** Nothing here orders one operation behind another. A put replaces a whole entry at once, and other
 * tabs can trim at any time, so a missing entry is always a normal miss.
 */
export class CacheStorageAdmittedStore implements AdmittedModuleStore {
  private readonly writing = new Set<string>()
  private writingBytes = 0
  private swept = false

  constructor(
    private readonly storage: CacheStorage,
    private readonly origin: string,
    private readonly limits: StoreLimits = ADMITTED_STORE_LIMITS,
    readonly waitMs: AdmittedModuleStore["waitMs"] = storeWaitMs,
    private readonly startTimer: StartTimer = hostTimer,
  ) {}

  private name(profile: InterruptRewriteProfile): string {
    return ADMITTED_CACHE_PREFIX + interruptTransformId(this.limits, profile)
  }

  async open(source: AdmittedSource): Promise<AdmittedEntry | undefined> {
    const start = programTime()
    try {
      const cacheName = this.name(source.profile)
      const key = admittedKey(this.origin, source, this.limits)
      const response = await this.storage.match(key, { cacheName })
      return response && admittedEntry(response, this.limits)
    } catch (error) {
      storeError("open", start, error)
      return undefined
    } finally {
      void this.sweep()
    }
  }

  /** Deletes the caches of other versions, once per page and after its first lookup. */
  private async sweep(): Promise<void> {
    if (this.swept) return
    this.swept = true
    const start = programTime()
    const current = [this.name(InterruptProfile.Ordinary), this.name(InterruptProfile.Supervised)]
    try {
      const names = await this.storage.keys()
      const obsolete = names.filter(
        (name) => name.startsWith(ADMITTED_CACHE_PREFIX) && !current.includes(name),
      )
      await Promise.all(obsolete.map((name) => this.storage.delete(name)))
    } catch (error) {
      storeError("sweep", start, error)
    }
  }

  async put(
    source: AdmittedSource,
    admitted: Uint8Array<ArrayBuffer>,
    receipt?: PreparedReceipt,
  ): Promise<void> {
    const bytes = admitted.byteLength
    const key = admittedKey(this.origin, source, this.limits)
    if (!this.mayWrite(key, bytes)) return
    const start = programTime()
    this.writing.add(key)
    this.writingBytes += bytes
    const opening = this.openForWrite(source.profile)
    try {
      const cache = await withDeadline(opening, WRITE_OPEN_LIMIT_MS, this.startTimer)
      if (cache === DEADLINE_LATE) throw new Error("Cache Storage did not open in time")
      await cache.put(key, await entryResponse(admitted, receipt))
      await this.trim(cache)
      programStage("store-put", start, { bytes })
    } catch (error) {
      storeError("put", start, error, bytes)
    } finally {
      this.writingBytes -= bytes
      // A program whose cache never opened gets no second write behind the first.
      const settled = () => this.writing.delete(key)
      void opening.then(settled, settled)
    }
  }

  private async openForWrite(profile: InterruptRewriteProfile): Promise<Cache> {
    return this.storage.open(this.name(profile))
  }

  /** A refused program is stored on a later visit. */
  private mayWrite(key: string, bytes: number): boolean {
    if (bytes > this.limits.maxEntryBytes || this.writing.has(key)) return false
    return this.writingBytes === 0 || this.writingBytes + bytes <= MAX_WRITING_BYTES
  }

  private async trim(cache: Cache): Promise<void> {
    const entries: { key: Request; size: number }[] = []
    let total = 0
    for (const key of await cache.keys()) {
      const response = await cache.match(key)
      const size = response && entrySize(response, this.limits)
      if (size === undefined) {
        await cache.delete(key)
        continue
      }
      entries.push({ key, size })
      total += size
    }
    let remaining = entries.length
    for (const entry of entries) {
      if (remaining <= this.limits.maxEntries && total <= this.limits.maxTotalBytes) break
      await cache.delete(entry.key)
      total -= entry.size
      remaining--
    }
  }
}

export function cacheStorageAdmittedStore(): AdmittedModuleStore | null {
  const start = programTime()
  try {
    if (!globalThis.caches) return null
    if (typeof location === "undefined" || !/^https?:\/\//.test(location.origin)) return null
    return new CacheStorageAdmittedStore(globalThis.caches, location.origin)
  } catch (error) {
    storeError("capability", start, error)
    return null
  }
}
