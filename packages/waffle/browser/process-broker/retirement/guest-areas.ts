import type { BufferCharge } from "../../../memory/reservations.js"
import { IdleSlabPool, type SlabPoolClock } from "../../../memory/slab-pool.js"
import { objectFreeze } from "../../../proc/intrinsics/core.js"
import type { OwnerRequestArea } from "../../../proc/owner/lane.js"

/** Cap on pooled proven-unmapped guest owner areas (8 x ~128 KiB <= 1.0 MiB). */
const GUEST_AREA_POOL_MAX = 8
/** Skip pooling guest request bodies that grew past 32 KiB so large commands never pin backing. */
const GUEST_AREA_POOL_MAX_BODY_BYTES = 32_768

const GuestLaneState = objectFreeze({
  RUNNING: "running",
  UNMAPPED: "unmapped",
  UNPROVEN: "unproven",
} as const)
type GuestLaneState = (typeof GuestLaneState)[keyof typeof GuestLaneState]

export interface GuestLaneEntry {
  readonly area: OwnerRequestArea
  readonly laneCharge: BufferCharge | undefined
  readonly bodyCharge: BufferCharge | undefined
  guest: GuestLaneState
  poolable: boolean
  exposed: boolean
  deferred: boolean
  handedOff: boolean
}

function zeroOwnerRequestArea(area: OwnerRequestArea): void {
  new Uint8Array(area.lane, 0, area.lane.byteLength).fill(0)
  new Uint8Array(area.body, 0, area.body.byteLength).fill(0)
}

export interface GuestAreaRegistryOptions {
  readonly clock?: SlabPoolClock | undefined
  readonly allocate: () => OwnerRequestArea
  readonly release: (area: OwnerRequestArea) => void
  readonly charge?: ((buffer: SharedArrayBuffer) => BufferCharge | undefined) | undefined
  readonly isPrivate?: (() => boolean) | undefined
  readonly isClosed: () => boolean
  readonly isOwnerHolding: (key: number) => boolean
  readonly isLaneOpen: (key: number) => boolean
}

/**
 * Owns guest `OwnerRequestArea` (`{ lane, body }`) deferral, external exposure, unproven debt,
 * and bounded proven-unmapped slab pooling for `ProcessOwnerHost`.
 */
export class GuestAreaRegistry {
  readonly lanes = new Map<number, GuestLaneEntry>()
  private readonly pool: IdleSlabPool<OwnerRequestArea>
  private areasExposed = false

  constructor(private readonly options: GuestAreaRegistryOptions) {
    this.pool = new IdleSlabPool({
      capacity: GUEST_AREA_POOL_MAX,
      clock: options.clock,
    })
  }

  /**
   * Drain and expose pooled guest areas, mark every active/in-flight guest area exposed, and
   * disable future pooling once process services leave the runtime.
   */
  exposeAreas(): void {
    this.areasExposed = true
    this.pool.expose()
    for (const entry of this.lanes.values()) {
      if (entry.poolable) this.markExposed(entry)
    }
  }

  acquire(): OwnerRequestArea {
    if (this.canPool()) {
      const pooled = this.pool.take()
      if (pooled) return pooled
    }
    return this.options.allocate()
  }

  beginGuest(key: number, area: OwnerRequestArea): GuestLaneEntry {
    const entry: GuestLaneEntry = {
      area,
      laneCharge: this.options.charge?.(area.lane),
      bodyCharge: this.options.charge?.(area.body),
      guest: GuestLaneState.RUNNING,
      poolable: true,
      exposed: false,
      deferred: false,
      handedOff: false,
    }
    this.defer(entry)
    this.lanes.set(key, entry)
    return entry
  }

  handoff(entry: GuestLaneEntry): void {
    entry.handedOff = true
    if (this.isExposed()) this.markExposed(entry)
  }

  failRegistration(key: number, area: OwnerRequestArea, entry: GuestLaneEntry | undefined): void {
    if (entry) {
      entry.poolable = false
      return
    }
    this.lanes.set(key, {
      area,
      laneCharge: this.options.charge?.(area.lane),
      bodyCharge: this.options.charge?.(area.body),
      guest: GuestLaneState.UNMAPPED,
      poolable: false,
      exposed: false,
      deferred: false,
      handedOff: false,
    })
  }

  stopped(key: number, unmapped: boolean): void {
    const entry = this.lanes.get(key)
    if (!entry) return
    if (entry.guest === GuestLaneState.UNPROVEN) {
      this.settle(key)
      return
    }
    if (unmapped) entry.guest = GuestLaneState.UNMAPPED
    else this.markUnproven(entry)
    this.settle(key)
  }

  settle(key: number): void {
    const entry = this.lanes.get(key)
    if (
      !entry ||
      this.options.isOwnerHolding(key) ||
      entry.guest === GuestLaneState.RUNNING ||
      this.options.isLaneOpen(key)
    )
      return
    this.lanes.delete(key)
    if (entry.guest === GuestLaneState.UNPROVEN) {
      this.markUnproven(entry)
      return
    }
    if (entry.exposed || (entry.handedOff && this.isExposed())) {
      this.markExposed(entry)
      this.undefer(entry)
      return
    }
    this.undefer(entry)
    if (entry.poolable) this.recycle(entry.area, entry.laneCharge, entry.bodyCharge)
    else this.options.release(entry.area)
  }

  settleAll(): void {
    for (const key of Array.from(this.lanes.keys())) this.settle(key)
  }

  markActiveOwnerAreasUnproven(): void {
    for (const [key, entry] of this.lanes) {
      if (!this.options.isOwnerHolding(key)) continue
      this.markUnproven(entry)
    }
  }

  dispose(): void {
    this.pool.dispose()
  }

  private isExposed(): boolean {
    return this.areasExposed || this.options.isPrivate?.() === false
  }

  private canPool(): boolean {
    return !this.options.isClosed() && !this.isExposed()
  }

  private defer(entry: GuestLaneEntry): void {
    if (entry.deferred) return
    entry.deferred = true
    entry.laneCharge?.defer()
    entry.bodyCharge?.defer()
  }

  private undefer(entry: GuestLaneEntry): void {
    if (!entry.deferred) return
    entry.deferred = false
    entry.laneCharge?.undefer()
    entry.bodyCharge?.undefer()
  }

  private markExposed(entry: GuestLaneEntry): void {
    if (entry.exposed || entry.guest === GuestLaneState.UNPROVEN) return
    entry.exposed = true
    entry.laneCharge?.expose()
    entry.bodyCharge?.expose()
  }

  private markUnproven(entry: GuestLaneEntry): void {
    entry.guest = GuestLaneState.UNPROVEN
    entry.deferred = false
    entry.laneCharge?.unproven()
    entry.bodyCharge?.unproven()
  }

  private recycle(
    area: OwnerRequestArea,
    laneCharge = this.options.charge?.(area.lane),
    bodyCharge = this.options.charge?.(area.body),
  ): void {
    if (!this.canPool() || area.body.byteLength > GUEST_AREA_POOL_MAX_BODY_BYTES) {
      this.options.release(area)
      return
    }
    if (!laneCharge || !bodyCharge) {
      this.options.release(area)
      return
    }
    this.pool.offer(area, [laneCharge, bodyCharge], zeroOwnerRequestArea)
  }
}
