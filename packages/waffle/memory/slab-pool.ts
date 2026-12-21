import type { BufferCharge } from "./reservations.js"

/** Default idle expiry window for pooled proven-unmapped SAB slabs. */
export const SLAB_POOL_IDLE_MS = 30_000

/** Clock seam for idle slab expiration; tests inject a deterministic manual clock. */
export interface SlabPoolClock {
  /** Schedule `fire` once after `ms`; the returned callback cancels the timer. */
  after(ms: number, fire: () => void): () => void
}

/** Default slab expiry clock: unref'd so idle slabs never keep Bun/Node alive. */
export const defaultSlabPoolClock: SlabPoolClock = {
  after(ms, fire) {
    const timer = setTimeout(fire, ms)
    ;(timer as { unref?: () => void }).unref?.()
    return () => clearTimeout(timer)
  },
}

interface SlabPoolEntry<T> {
  readonly value: T
  readonly charges: readonly BufferCharge[]
  active: boolean
  cancelTimer?: (() => void) | undefined
}

export interface IdleSlabPoolOptions<T> {
  readonly capacity: number
  readonly idleMs?: number | undefined
  readonly clock?: SlabPoolClock | undefined
  /** Optional externally visible backing array mirrored 1:1 with the pool's active entries. */
  readonly items?: T[] | undefined
}

function releaseAll(charges: readonly BufferCharge[]): void {
  for (const charge of charges) charge.release()
}

/**
 * Bounded, zero-on-return slab pool for proven-unmapped `SharedArrayBuffer` entries backed by
 * `BufferCharge.idle()` / `reclaim()`. Multi-buffer entries share one eviction callback so ledger
 * eviction, 30 s idle expiry, and disposal treat them indivisibly.
 */
export class IdleSlabPool<T> {
  private readonly capacity: number
  private readonly idleMs: number
  private readonly clock: SlabPoolClock
  private readonly items: T[]
  private readonly entries: SlabPoolEntry<T>[] = []
  private disposed = false

  constructor(options: IdleSlabPoolOptions<T>) {
    this.capacity = options.capacity
    this.idleMs = options.idleMs ?? SLAB_POOL_IDLE_MS
    this.clock = options.clock ?? defaultSlabPoolClock
    this.items = options.items ?? []
  }

  get size(): number {
    return this.entries.length
  }

  get full(): boolean {
    return this.entries.length >= this.capacity
  }

  /**
   * Transition `charges` to `ChargeState.Idle` under one indivisible eviction registration, zero
   * `value`, and keep it until checkout, ledger eviction, idle expiry, or disposal. If pooling is
   * refused (disposed, full, or any charge is ineligible), releases all `charges` and returns false.
   */
  offer(value: T, charges: readonly BufferCharge[], zero: (value: T) => void): boolean {
    if (this.disposed || this.entries.length >= this.capacity || charges.length === 0) {
      releaseAll(charges)
      return false
    }
    const entry: SlabPoolEntry<T> = { value, charges, active: true }
    const evict = () => this.removeEntry(entry)
    for (const charge of charges) {
      if (charge.idle(evict)) continue
      releaseAll(charges)
      return false
    }
    zero(value)
    this.entries.push(entry)
    this.items.push(value)
    entry.cancelTimer = this.clock.after(this.idleMs, () => this.expireEntry(entry))
    return true
  }

  /** Check out the most recently returned slab, cancelling its idle timer and reclaiming charges. */
  take(): T | undefined {
    while (this.entries.length > 0) {
      const entry = this.entries.pop()!
      this.items.pop()
      entry.active = false
      entry.cancelTimer?.()
      entry.cancelTimer = undefined
      if (this.reclaimAll(entry.charges)) return entry.value
      releaseAll(entry.charges)
    }
    return undefined
  }

  /** Release every currently pooled slab and cancel all timers without permanently closing the pool. */
  flush(): void {
    const pending = this.entries.splice(0)
    this.items.length = 0
    for (const entry of pending) {
      entry.active = false
      entry.cancelTimer?.()
      entry.cancelTimer = undefined
      releaseAll(entry.charges)
    }
  }

  /** Permanently close this pool, releasing every pooled slab and refusing later insertions. */
  dispose(): void {
    this.disposed = true
    this.flush()
  }

  private removeEntry(entry: SlabPoolEntry<T>): void {
    if (!entry.active) return
    entry.active = false
    entry.cancelTimer?.()
    entry.cancelTimer = undefined
    const index = this.entries.indexOf(entry)
    if (index < 0) return
    this.entries.splice(index, 1)
    this.items.splice(index, 1)
  }

  private expireEntry(entry: SlabPoolEntry<T>): void {
    if (!entry.active) return
    this.removeEntry(entry)
    releaseAll(entry.charges)
  }

  private reclaimAll(charges: readonly BufferCharge[]): boolean {
    for (const charge of charges) {
      if (!charge.reclaim()) return false
    }
    return true
  }
}
