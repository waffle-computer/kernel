import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import {
  matchesAnyLazyPrefix,
  normalizeLazyPath,
  normalizeLazyPrefix,
  type LazyPathLookup,
  type LazyPathMatch,
  type LazyPathSpec,
} from "../transport/kernel-lazy-paths.js"
import type { PageRequests } from "./page-request.js"
import { LazyPathEventType } from "./protocol.js"

interface RegistrationEntry {
  readonly paths: Set<string>
  readonly prefixes: Set<string>
}

interface ActiveMaterialization {
  readonly registrationId: number
  readonly path: string
  readonly abort: (reason: AbortReason) => void
}

const AbortReasonKind = {
  CANCEL: "cancel",
  DISPOSED_REGISTRATION: "disposed-registration",
  MATERIALIZED: "materialized",
} as const

type AbortReason =
  | {
      readonly kind: typeof AbortReasonKind.CANCEL
      readonly errno: ErrnoCode
      readonly message: string
    }
  | { readonly kind: typeof AbortReasonKind.DISPOSED_REGISTRATION }
  | { readonly kind: typeof AbortReasonKind.MATERIALIZED }

class RetryMaterializationAbort extends Error {
  constructor(message: string) {
    super(message)
  }
}

/**
 * Kernel-worker registry of consumer-registered lazy paths and directory prefixes.
 * Keeps an O(1) empty fast-path so warm boots and ordinary ENOENTs incur zero page RPCs,
 * tracks a monotonic epoch across `register`/`markMaterialized`/`dispose` to close miss races,
 * wakes active waiters whose path is published via `markMaterialized`, and issues one independent
 * cancellable `PageRequests` RPC per waiter.
 */
export class LazyPathRegistry implements LazyPathLookup {
  private readonly registrations = new Map<number, RegistrationEntry>()
  private readonly active = new Set<ActiveMaterialization>()
  private totalPaths = 0
  private totalPrefixes = 0
  private _epoch = 0
  private parkedEnded = false

  constructor(private readonly page: PageRequests) {}

  get isEmpty(): boolean {
    return this.totalPaths === 0 && this.totalPrefixes === 0
  }

  get epoch(): number {
    return this._epoch
  }

  register(registrationId: number, spec: LazyPathSpec): void {
    if (this.registrations.has(registrationId)) this.unregister(registrationId)
    const paths = new Set<string>()
    for (const raw of spec.paths) paths.add(normalizeLazyPath(raw))
    const prefixes = new Set<string>()
    for (const raw of spec.prefixes ?? []) prefixes.add(normalizeLazyPrefix(raw))
    this.registrations.set(registrationId, { paths, prefixes })
    this.totalPaths += paths.size
    this.totalPrefixes += prefixes.size
    this._epoch++
  }

  markMaterialized(registrationId: number, spec: Partial<LazyPathSpec>): void {
    const entry = this.registrations.get(registrationId)
    if (!entry) return
    const donePaths = new Set<string>()
    for (const raw of spec.paths ?? []) {
      const normalized = normalizeLazyPath(raw)
      donePaths.add(normalized)
      if (entry.paths.delete(normalized)) this.totalPaths--
    }
    const donePrefixes = new Set<string>()
    for (const raw of spec.prefixes ?? []) {
      const normalized = normalizeLazyPrefix(raw)
      donePrefixes.add(normalized)
      if (entry.prefixes.delete(normalized)) this.totalPrefixes--
    }
    this._epoch++
    if (donePaths.size === 0 && donePrefixes.size === 0) return
    for (const pending of Array.from(this.active)) {
      if (pending.registrationId !== registrationId) continue
      if (donePaths.has(pending.path) || matchesAnyLazyPrefix(donePrefixes, pending.path)) {
        pending.abort({ kind: AbortReasonKind.MATERIALIZED })
      }
    }
  }

  unregister(registrationId: number): void {
    const entry = this.registrations.get(registrationId)
    if (entry) {
      this.registrations.delete(registrationId)
      this.totalPaths -= entry.paths.size
      this.totalPrefixes -= entry.prefixes.size
      this._epoch++
    }
    for (const pending of Array.from(this.active)) {
      if (pending.registrationId === registrationId) {
        pending.abort({ kind: AbortReasonKind.DISPOSED_REGISTRATION })
      }
    }
  }

  match(normalizedPath: string): LazyPathMatch | undefined {
    if (this.isEmpty) return undefined
    for (const [registrationId, entry] of this.registrations) {
      if (entry.paths.has(normalizedPath)) return { registrationId, path: normalizedPath }
      if (entry.prefixes.size > 0 && matchesAnyLazyPrefix(entry.prefixes, normalizedPath)) {
        return { registrationId, path: normalizedPath }
      }
    }
    return undefined
  }

  /**
   * Request page-side materialization for one waiter. Each caller gets its own independent
   * `PageRequests` id and cancellation path; aborting `signal` cancels only this waiter.
   */
  async materialize(
    matched: LazyPathMatch,
    signal: AbortSignal | undefined,
    cancelErrno: ErrnoCode,
  ): Promise<void> {
    if (this.parkedEnded) {
      throw new VfsErrnoError(cancelErrno, "VFS Kernel Worker disposed")
    }
    if (signal?.aborted) {
      throw new VfsErrnoError(cancelErrno, "Lazy path materialization cancelled")
    }
    const local = new AbortController()
    let abortReason: AbortReason | undefined
    const triggerAbort = (reason: AbortReason): void => {
      if (abortReason !== undefined) return
      abortReason = reason
      local.abort()
    }
    const onCallerAbort = () => {
      triggerAbort({
        kind: AbortReasonKind.CANCEL,
        errno: cancelErrno,
        message: "Lazy path materialization cancelled",
      })
    }
    const pending: ActiveMaterialization = {
      registrationId: matched.registrationId,
      path: matched.path,
      abort: triggerAbort,
    }
    this.active.add(pending)
    signal?.addEventListener("abort", onCallerAbort, { once: true })
    try {
      await this.page.requestWithAbort<void>(
        (request) => ({
          type: LazyPathEventType.MATERIALIZE,
          request,
          registrationId: matched.registrationId,
          path: matched.path,
        }),
        (request) => ({ type: LazyPathEventType.CANCEL, request }),
        local.signal,
        () => this.buildAbortError(abortReason, cancelErrno),
      )
    } catch (error) {
      if (error instanceof RetryMaterializationAbort && !signal?.aborted && !this.parkedEnded) {
        return
      }
      throw error
    } finally {
      this.active.delete(pending)
      signal?.removeEventListener("abort", onCallerAbort)
    }
  }

  private buildAbortError(reason: AbortReason | undefined, fallbackErrno: ErrnoCode): Error {
    if (reason?.kind === AbortReasonKind.DISPOSED_REGISTRATION) {
      return new RetryMaterializationAbort("Lazy path registration disposed")
    }
    if (reason?.kind === AbortReasonKind.MATERIALIZED) {
      return new RetryMaterializationAbort("Lazy path marked materialized")
    }
    if (reason?.kind === AbortReasonKind.CANCEL) {
      return new VfsErrnoError(reason.errno, reason.message)
    }
    return new VfsErrnoError(fallbackErrno, "Lazy path materialization cancelled")
  }

  /** Abort all in-flight materializations (for workspace takeover quiesce) without permanently ending. */
  abortActive(errno: ErrnoCode, message: string): void {
    for (const pending of Array.from(this.active)) {
      pending.abort({ kind: AbortReasonKind.CANCEL, errno, message })
    }
  }

  /** Disposal: permanently stop new materializations and abort every in-flight waiter immediately. */
  endParkedWaits(): void {
    this.parkedEnded = true
    this.abortActive(Errno.ECANCELED, "VFS Kernel Worker disposed")
  }
}
