import { objectFreeze } from "../proc/intrinsics/core.js"
import type { Holder } from "./charges.js"
import { ProgramBufferKind, type ProgramBufferMeta } from "./control.js"

const MAX_ALLOCATION_ID_LENGTH = 128
const CELL_BYTES = Int32Array.BYTES_PER_ELEMENT

const VALID_KINDS: ReadonlySet<string> = new Set(Object.values(ProgramBufferKind))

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
  /** Upgrade all tracked program-buffer entries to externally exposed (wait for GC receipts). */
  exposeAll(): void
}

export interface PendingProgramBuffer {
  readonly state: "pending"
  readonly key: string
  readonly bytes: number
  readonly buffer: SharedArrayBuffer
  finished: boolean
  unproven: boolean
  exposed: boolean
}

interface SettledProgramBuffer {
  readonly state: "holder"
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
  private allExposed = false

  constructor(private readonly host: ProgramBufferLedgerHost) {}

  get isExposed(): boolean {
    return this.allExposed
  }

  /** Record a validated bounded-quota receipt before `boundedQuota.settle()`. Returns key if new. */
  registerPending(meta: ProgramBufferMeta, buffer: SharedArrayBuffer): string | undefined {
    const key = entryKey(meta.allocationId, meta.kind)
    if (this.entries.has(key)) return undefined
    this.entries.set(key, {
      state: "pending",
      key,
      bytes: buffer.byteLength,
      buffer,
      finished: false,
      unproven: false,
      exposed: this.allExposed,
    })
    return key
  }

  /** Consume and detach a settling bounded quota's pending entries so `settle()` can create holders. */
  takePending(keys: readonly string[]): PendingProgramBuffer[] {
    const taken: PendingProgramBuffer[] = []
    for (const key of keys) {
      const entry = this.entries.get(key)
      if (!entry || entry.state !== "pending") continue
      this.entries.delete(key)
      taken.push(entry)
    }
    return taken
  }

  /** Drop pending entries when a bounded quota is retained whole as unproven Debt. */
  discardPending(keys: readonly string[]): void {
    for (const key of keys) {
      const entry = this.entries.get(key)
      if (entry?.state === "pending") this.entries.delete(key)
    }
  }

  /** Bind a newly split bounded `program-buffer` holder awaiting late `finished()` proof. */
  bindHolder(key: string, holder: Holder): void {
    if (this.allExposed) holder.exposed = true
    this.entries.set(key, { state: "holder", key, holder })
  }

  /** Record an unbounded `program-buffer` holder on receipt. Returns key if new, else undefined. */
  registerHolder(meta: ProgramBufferMeta, holder: Holder): string | undefined {
    const key = entryKey(meta.allocationId, meta.kind)
    if (this.entries.has(key)) return undefined
    if (this.allExposed) holder.exposed = true
    this.entries.set(key, { state: "holder", key, holder })
    return key
  }

  /** Mark one unbounded receipt unproven when its creator stopped without proof. */
  markKeyUnproven(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    if (entry.state === "holder") this.host.markUnproven(entry.holder)
  }

  finished(allocationId: string, kinds: readonly ProgramBufferKind[]): void {
    for (const kind of kinds) {
      const key = entryKey(allocationId, kind)
      const entry = this.entries.get(key)
      if (!entry) continue
      if (entry.state === "pending") {
        if (!entry.unproven) entry.finished = true
        continue
      }
      this.entries.delete(key)
      this.host.finishHolder(entry.holder)
    }
  }

  unproven(allocationId: string, kinds: readonly ProgramBufferKind[]): void {
    for (const kind of kinds) {
      const key = entryKey(allocationId, kind)
      const entry = this.entries.get(key)
      if (!entry) continue
      if (entry.state === "pending") {
        entry.unproven = true
        entry.finished = false
        continue
      }
      this.entries.delete(key)
      this.host.markUnproven(entry.holder)
    }
  }

  exposeAll(): void {
    this.allExposed = true
    for (const entry of this.entries.values()) {
      if (entry.state === "pending") entry.exposed = true
      else entry.holder.exposed = true
    }
  }
}
