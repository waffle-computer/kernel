import { objectFreeze } from "../proc/intrinsics/core.js"
import type { Holder } from "./charges.js"
import { ProgramBufferKind, type ProgramBufferMeta } from "./control.js"

const MAX_ALLOCATION_ID_LENGTH = 128
const CELL_BYTES = Int32Array.BYTES_PER_ELEMENT

const VALID_KINDS: ReadonlySet<string> = new Set(Object.values(ProgramBufferKind))

/** Pipe ring buffer only (`251,720 B`), exposed when relayed to an embedder filesystem Worker. */
export const PIPE_RING_KINDS: readonly ProgramBufferKind[] = objectFreeze([
  ProgramBufferKind.PIPE_RING,
])

/** Pipe `fdflags` cells (`4 B` each), exposed when relayed to an embedder filesystem Worker. */
export const PIPE_FLAGS_KINDS: readonly ProgramBufferKind[] = objectFreeze([
  ProgramBufferKind.PIPE_READ_FLAGS,
  ProgramBufferKind.PIPE_WRITE_FLAGS,
])

/** Creator-only lifetime cells (4 B each), unmapped once the creator physical Worker exits. */
export const PIPE_LIFETIME_KINDS: readonly ProgramBufferKind[] = objectFreeze([
  ProgramBufferKind.PIPE_READ_LIFETIME,
  ProgramBufferKind.PIPE_WRITE_LIFETIME,
])

/** Shared pipe ring + fdflags cells, unmapped once all physical recipients, owner, kernel, and ServedCells drop them. */
export const PIPE_RING_AND_FLAGS_KINDS: readonly ProgramBufferKind[] = objectFreeze([
  ProgramBufferKind.PIPE_RING,
  ProgramBufferKind.PIPE_READ_FLAGS,
  ProgramBufferKind.PIPE_WRITE_FLAGS,
])

/** All five guest-allocated buffers belonging to one physical `OwnPipeBuffers` allocation. */
export const ALL_PIPE_BUFFER_KINDS: readonly ProgramBufferKind[] = objectFreeze([
  ProgramBufferKind.PIPE_RING,
  ProgramBufferKind.PIPE_READ_LIFETIME,
  ProgramBufferKind.PIPE_WRITE_LIFETIME,
  ProgramBufferKind.PIPE_READ_FLAGS,
  ProgramBufferKind.PIPE_WRITE_FLAGS,
])

const ProgramBufferState = objectFreeze({
  PENDING: "pending",
  HOLDER: "holder",
} as const)

function isCellKind(kind: ProgramBufferKind): boolean {
  return kind !== ProgramBufferKind.PIPE_RING
}

function entryKey(allocationId: string, kind: ProgramBufferKind): string {
  return `${allocationId}:${kind}`
}

/** Validates guest-reported allocation metadata and fixed buffer byte length before ledger tracking. */
export function isValidProgramBufferMeta(
  buffer: SharedArrayBuffer,
  meta: unknown,
): meta is ProgramBufferMeta {
  if (!meta || typeof meta !== "object") return false
  const candidate = meta as { readonly kind?: unknown; readonly allocationId?: unknown }
  if (typeof candidate.kind !== "string" || !VALID_KINDS.has(candidate.kind)) return false
  if (
    typeof candidate.allocationId !== "string" ||
    candidate.allocationId.length === 0 ||
    candidate.allocationId.length > MAX_ALLOCATION_ID_LENGTH
  ) {
    return false
  }
  if ("growable" in buffer && buffer.growable) return false
  const kind = candidate.kind as ProgramBufferKind
  if (isCellKind(kind)) return buffer.byteLength === CELL_BYTES
  return buffer.byteLength > 0
}

/** Public ledger surface through which `PipeReturns` reports physical unmapping without owning bytes. */
export interface ProgramBufferRegistry {
  /** Every mapper of `(allocationId, kind)` proved exit/drop: transition holder out of Debt/deferred. */
  finished(allocationId: string, kinds: readonly ProgramBufferKind[]): void
  /** Some mapper of `(allocationId, kind)` stopped without proof: hold permanently as Debt. */
  unproven(allocationId: string, kinds: readonly ProgramBufferKind[]): void
  /** Upgrade specific `(allocationId, kind)` entries (pending, live, or upcoming) to externally exposed. */
  expose(allocationId: string, kinds: readonly ProgramBufferKind[]): void
  /** Discard any pre-registered exposure keys for an allocation that settled without guest receipts. */
  forget?(allocationId: string): void
  /** Upgrade all tracked program-buffer entries to externally exposed (wait for GC receipts). */
  exposeAll(): void
}

export interface PendingProgramBuffer {
  readonly state: typeof ProgramBufferState.PENDING
  readonly key: string
  readonly bytes: number
  readonly buffer: SharedArrayBuffer
  finished: boolean
  unproven: boolean
  exposed: boolean
}

interface SettledProgramBuffer {
  readonly state: typeof ProgramBufferState.HOLDER
  readonly key: string
  readonly holder: Holder
}

type ProgramBufferEntry = PendingProgramBuffer | SettledProgramBuffer

export interface ProgramBufferLedgerHost {
  finishHolder(holder: Holder): void
  markUnproven(holder: Holder): void
}

/**
 * Ledger-owned registry mapping creator-minted `(allocationId, kind)` keys to pending bounded
 * quota receipts or live `scope: "program-buffer"` holders. Keeps all byte accounting inside the
 * shared-memory ledger (`docs/architecture/owners.md`) while `PipeReturns` supplies only physical
 * unmapping proofs.
 */
export class ProgramBuffers implements ProgramBufferRegistry {
  private readonly entries = new Map<string, ProgramBufferEntry>()
  /** Keys exposed before the creator's `SHARED_CONTROL_ALLOCATION` receipt reached the page. */
  private readonly exposedKeys = new Set<string>()
  private allExposed = false

  constructor(private readonly host: ProgramBufferLedgerHost) {}

  get isExposed(): boolean {
    return this.allExposed
  }

  /** Record a validated bounded-quota receipt before `boundedQuota.settle()`. Returns key if new. */
  registerPending(meta: ProgramBufferMeta, buffer: SharedArrayBuffer): string | undefined {
    const key = entryKey(meta.allocationId, meta.kind)
    if (this.entries.has(key)) return undefined
    const preExposed = this.exposedKeys.delete(key)
    this.entries.set(key, {
      state: ProgramBufferState.PENDING,
      key,
      bytes: buffer.byteLength,
      buffer,
      finished: false,
      unproven: false,
      exposed: this.allExposed || preExposed,
    })
    return key
  }

  /** Consume and detach a settling bounded quota's pending entries so `settle()` can create holders. */
  takePending(keys: readonly string[]): PendingProgramBuffer[] {
    const taken: PendingProgramBuffer[] = []
    for (const key of keys) {
      const entry = this.entries.get(key)
      if (!entry || entry.state !== ProgramBufferState.PENDING) continue
      this.entries.delete(key)
      taken.push(entry)
    }
    return taken
  }

  /** Drop pending entries when a bounded quota is retained whole as unproven Debt. */
  discardPending(keys: readonly string[]): void {
    for (const key of keys) {
      this.exposedKeys.delete(key)
      const entry = this.entries.get(key)
      if (entry?.state === ProgramBufferState.PENDING) this.entries.delete(key)
    }
  }

  /** Bind a newly split bounded `program-buffer` holder awaiting late `finished()` proof. */
  bindHolder(key: string, holder: Holder): void {
    const preExposed = this.exposedKeys.delete(key)
    if (this.allExposed || preExposed) holder.exposed = true
    this.entries.set(key, { state: ProgramBufferState.HOLDER, key, holder })
  }

  /** Record an unbounded `program-buffer` holder on receipt. Returns key if new, else undefined. */
  registerHolder(meta: ProgramBufferMeta, holder: Holder): string | undefined {
    const key = entryKey(meta.allocationId, meta.kind)
    if (this.entries.has(key)) return undefined
    const preExposed = this.exposedKeys.delete(key)
    if (this.allExposed || preExposed) holder.exposed = true
    this.entries.set(key, { state: ProgramBufferState.HOLDER, key, holder })
    return key
  }

  /** Mark one unbounded receipt unproven when its creator stopped without proof. */
  markKeyUnproven(key: string): void {
    this.exposedKeys.delete(key)
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    if (entry.state === ProgramBufferState.HOLDER) this.host.markUnproven(entry.holder)
  }

  finished(allocationId: string, kinds: readonly ProgramBufferKind[]): void {
    for (const kind of kinds) {
      const key = entryKey(allocationId, kind)
      this.exposedKeys.delete(key)
      const entry = this.entries.get(key)
      if (!entry) continue
      if (entry.state === ProgramBufferState.PENDING) {
        entry.finished = !entry.unproven
        continue
      }
      this.entries.delete(key)
      this.host.finishHolder(entry.holder)
    }
  }

  unproven(allocationId: string, kinds: readonly ProgramBufferKind[]): void {
    for (const kind of kinds) {
      const key = entryKey(allocationId, kind)
      this.exposedKeys.delete(key)
      const entry = this.entries.get(key)
      if (!entry) continue
      if (entry.state === ProgramBufferState.PENDING) {
        entry.unproven = true
        entry.finished = false
        continue
      }
      this.entries.delete(key)
      this.host.markUnproven(entry.holder)
    }
  }

  expose(allocationId: string, kinds: readonly ProgramBufferKind[]): void {
    if (this.allExposed) return
    for (const kind of kinds) {
      const key = entryKey(allocationId, kind)
      const entry = this.entries.get(key)
      if (!entry) {
        this.exposedKeys.add(key)
        continue
      }
      if (entry.state === ProgramBufferState.PENDING) entry.exposed = true
      else entry.holder.exposed = true
    }
  }

  forget(allocationId: string): void {
    if (this.exposedKeys.size === 0) return
    for (const kind of ALL_PIPE_BUFFER_KINDS) {
      this.exposedKeys.delete(entryKey(allocationId, kind))
    }
  }

  exposeAll(): void {
    this.allExposed = true
    this.exposedKeys.clear()
    for (const entry of this.entries.values()) {
      if (entry.state === ProgramBufferState.PENDING) entry.exposed = true
      else entry.holder.exposed = true
    }
  }
}
