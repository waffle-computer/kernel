import {
  EvictionKind,
  selectEvictionPlan,
  type EvictionCandidate,
  type EvictionPlanItem,
} from "./eviction-plan.js"
import { issueGraphicsRetention, type GraphicsControlRetention } from "./graphics-retention.js"
import { ReservationHolders } from "./reservation-holders.js"
import { withRuntimeBudget } from "./runtime-budget.js"
import {
  CONTROL_GRANT_BYTES,
  CONTROL_GRANT_STATE_BYTES,
  consumedControlBytes,
  type ProgramBufferMeta,
  type SharedControlGrant,
} from "./control.js"
import {
  isValidProgramBufferMeta,
  ProgramBuffers,
  type ProgramBufferRegistry,
} from "./program-buffers.js"
import { objectFreeze } from "../proc/intrinsics/core.js"
import { isFailedAllocation } from "../proc/intrinsics/host.js"
import { AliasAdmission, AliasPhase } from "./shared-guest-phases.js"
import { SharedMemoryAdmissionError, SharedMemoryRefusalKind } from "./shared-memory-refusal.js"
export { SharedMemoryAdmissionError, type SharedMemoryRefusal } from "./shared-memory-refusal.js"
import type { MemoryDeclaration } from "./declarations.js"
import { PAGE_BYTES } from "./wasm-pages.js"
import {
  chargeBytes,
  HolderScope,
  shapeBytes,
  type AllocationShape,
  type BufferShape,
  type GroupMemoryShape,
  type Holder,
  type HolderLabel,
  type ReservationShape,
  type RuntimeBufferLabel,
} from "./charges.js"
export { PAGE_BYTES }
import { SharedGuestBackings, type SharedGuestAliasRecord } from "./shared-guest-backings.js"
import {
  ChargeState,
  type BackingOwner,
  type SharedGuestAlias,
  type SharedGuestMemoryPlan,
  type SharedGuestSnapshot,
  type SharedGuestSource,
} from "./shared-guest.js"
export type {
  BackingOwner,
  SharedGuestAlias,
  SharedGuestBacking,
  SharedGuestFence,
  SharedGuestMemoryPlan,
  SharedGuestSafetyReceipt,
  SharedGuestSnapshot,
  SharedGuestSource,
  SharedGuestStop,
  SharedGuestStopReceipt,
} from "./shared-guest.js"

import { CollectionPrompt } from "./collection-prompt.js"
import {
  bytes,
  pages,
  validatePlatform,
  type ReservedBytes,
  type WasmPages,
  type SharedMemoryPlatform,
} from "./platform.js"
export { bytes, pages, declareSharedMemoryPlatform } from "./platform.js"
export type {
  ReservedBytes,
  WasmPages,
  CountedKinds,
  SharedMemoryPlatform,
  SharedMemoryDeclaration,
} from "./platform.js"
export const UNBOUNDED_GROUP_MAXIMUM_PAGES = 65_536
export const BOUNDED_GROUP_MAXIMUM_PAGES = 16_384
export interface SharedMemorySnapshot {
  readonly platform: SharedMemoryPlatform
  readonly budgetBytes: number | null
  readonly reservedBytes: number
  readonly availableBytes: number | null
  /** Charged bytes whose release waits for the engine to collect them. */
  readonly awaitingReleaseBytes: number
  /** Bytes that no longer count against the budget but that the engine has not collected yet. */
  readonly uncollectedBytes: number
  readonly debtBytes: number
  readonly effectiveBudgetBytes: number | null
  readonly contradictions: readonly SharedMemoryContradiction[]
  readonly sharedGuests: readonly SharedGuestSnapshot[]
  readonly holders: readonly {
    readonly label: HolderLabel
    readonly shape: ReservationShape
    readonly scope: Holder["scope"]
    readonly state: ChargeState
    readonly declaredBytes: number
    readonly grownBytes: number | null
  }[]
}

interface SharedMemoryContradiction {
  readonly label: string
  readonly requestedBytes: number
  readonly totalChargedBytesAfterRefund: number
}
export interface Headroom {
  readonly bytes: ReservedBytes
}
/**
 * Counted pre-seal headroom for buffer shapes constructed later on attach. Consuming releases
 * the headroom and runs `attach` inside one atomic ledger transfer; releasing returns unconsumed
 * headroom immediately without constructing any backing.
 */
export interface AttachHeadroom {
  readonly bytes: ReservedBytes
  consume<T>(attach: () => T): T
  release(): void
}
export type GroupBacking =
  | {
      readonly kind: "growable"
      readonly memory: WebAssembly.Memory
      readonly maximumPages: WasmPages
      exposed: boolean
    }
  | {
      readonly kind: "fixed"
      readonly memory: WebAssembly.Memory
      readonly pages: WasmPages
      exposed: boolean
    }
export interface GroupMemorySource {
  control(length: number): SharedArrayBuffer
  create(shape: GroupMemoryShape, headroom: Headroom | null): GroupBacking
  /**
   * The group ended and every exit it waits for is proven. `unmapped` is false when a member
   * was released without that proof: the backing may still be pooled, but never refunded.
   */
  retire(backing: GroupBacking, unmapped: boolean): void
  /** `buffer` was handed out beyond the runtime: it keeps the backing charged until collected. */
  expose(backing: GroupBacking, buffer: SharedArrayBuffer): void
  failed(backing: GroupBacking): void
}
export interface ReservationSizing {
  groupShape(maximumPages?: number): GroupMemoryShape
}
export type ProcessGuestPlan =
  | { readonly kind: "declared"; readonly memories: readonly MemoryDeclaration[] }
  | { readonly kind: "undeclared" }
  | { readonly kind: "group" }
  | {
      readonly kind: "shared-alias"
      readonly alias: SharedGuestAlias
      readonly owner: BackingOwner
    }
/** How a process relates to the memory group: outside it, or joining the group a parent created. */
export const GroupPlan = objectFreeze({ NONE: "none", JOIN: "join" } as const)
export type GroupPlan = (typeof GroupPlan)[keyof typeof GroupPlan]

export interface ProcessPlan {
  readonly pid: number
  readonly executable: string
  readonly guest: ProcessGuestPlan
  readonly group: GroupPlan | { readonly create: GroupMemoryShape }
  /** The process gets a filesystem connection; adopted roots already own theirs. Every image of
   * a shared guest has one. */
  readonly connection: boolean
  readonly controls: boolean
}
export interface Ticket {
  retainControlsForGraphics(): GraphicsControlRetention
  readonly control: SharedControlGrant
  readonly group: Headroom | null
  /** How far the admission got: `abort` acts while `Admitted`, a stop after `Launched`. */
  readonly admission: Exclude<AliasAdmission, typeof AliasAdmission.Unclaimed>
  abort(): void
  launched(): LaunchedTicket
}
/** One image's view of its control accounting. */
interface ImageControl {
  retain(): GraphicsControlRetention
  readonly grant: SharedControlGrant
  receipt(buffer: SharedArrayBuffer, meta?: ProgramBufferMeta): void
  stopped(unmapped: boolean): void
  failed(): void
}
/** A bounded control quota's accounting, settled once by whoever proves its Workers stopped. */
interface BoundedQuota {
  readonly grant: SharedControlGrant
  receipt(buffer: SharedArrayBuffer, meta?: ProgramBufferMeta): void
  /** Every Worker that received the state word stopped: return unused quota. */
  settle(): void
  /** A Worker that received the state word may still map it: keep the quota as debt. */
  retainAsDebt(): void
}
export interface LaunchedTicket {
  controlAllocated(buffer: SharedArrayBuffer, meta?: ProgramBufferMeta): void
  stopped(unmapped?: boolean): void
  failed(errors: readonly unknown[]): void
}
export interface BufferCharge {
  /** Whether the ledger still holds this charge; false once released or collected. */
  readonly charged: boolean
  /** Whether an active deferral currently holds this charge. */
  readonly deferred: boolean
  /** Whether this charge is currently idle-pooled under an eviction registration. */
  readonly pooled: boolean
  /** Mark the buffer handed out beyond this runtime without holding it strongly. */
  expose(): void
  /** Hold the buffer across runtime disposal and page wrapper collection until exit proof. */
  defer(): void
  /** End a guest-mapping hold once exit is proven, letting collection or immediate refund retire it. */
  undefer(): void
  /** Keep the buffer charged as debt permanently once its holder's exit cannot be proven. */
  unproven(): void
  /**
   * Place a live, unexposed, non-deferred, non-unproven buffer into an idle slab pool while
   * keeping its full reservation charged. Buffers sharing the same `evict` callback evict
   * indivisibly. Returns `false` if the runtime is disposed or the holder cannot be pooled.
   */
  idle(evict: () => void): boolean
  /**
   * Reclaim an idle slab-pooled buffer back to `ChargeState.Live` and clear its eviction
   * registration. Returns `false` if already evicted, exposed, or disposed.
   */
  reclaim(): boolean
  /** Return the buffer's charge if still live and unexposed, even after collection. */
  release(): void
}
interface ReservationOrigin {
  /** A failed wake must not wake its own retry or another failing wake. */
  readonly selfRollback?: boolean
}

export interface RuntimeReservations {
  readonly sizing: ReservationSizing
  readonly groups: GroupMemorySource
  readonly sharedGuests: SharedGuestSource
  readonly programBuffers: ProgramBufferRegistry
  buffer(label: RuntimeBufferLabel, shape: BufferShape): SharedArrayBuffer
  /**
   * Reserves buffer or shared Wasm capacity without constructing the backing ahead of demand.
   * Consuming releases the headroom and runs `attach` in one ledger transfer; releasing returns
   * unconsumed headroom immediately. Include a pending image plan to reserve the entire launch
   * in one capacity decision before its first lane is created.
   */
  reserveBuffers(
    shapes: readonly (BufferShape | GroupMemoryShape)[],
    options?: ReservationOrigin & { readonly plan?: ProcessPlan },
  ): AttachHeadroom
  /** Admits the data segments a filesystem root may still build, as one promise charged at its
   * full amount on every platform, before any consumer starts. The owner builds each segment
   * later, in another agent, so nothing is constructed or charged again when one appears. The
   * promise lasts as long as this page can reach `root`. That receipt proves local reachability
   * only: not that another agent closed, and not that a segment was reclaimed. The returned
   * function withdraws the promise when construction of the tree fails afterwards. */
  dataCapacity(root: SharedArrayBuffer, bytes: ReservedBytes): () => void
  ownsBuffer(label: RuntimeBufferLabel, buffer: SharedArrayBuffer): boolean
  /**
   * Records that a buffer this runtime constructed was handed out beyond it, to the application
   * or an embedder's Worker. Disposal then leaves its charge to finalization.
   */
  expose(buffer: SharedArrayBuffer): void
  /** Keep the original charge on clone. Expose aliases that can outlive the private tree's stop proof. */
  retainAlias(original: SharedArrayBuffer, alias: SharedArrayBuffer, exposed: boolean): boolean
  /**
   * Returns the charge for a buffer this runtime constructed, once nothing it started can reach
   * it any more: its owner dropped it and every Worker it was posted to has physically stopped.
   * The proof may arrive after disposal. A later finalization receipt only clears the record.
   * An exposed buffer waits for its own receipt.
   */
  release(label: RuntimeBufferLabel, buffer: SharedArrayBuffer): void
  /**
   * Captures a handle to a buffer this runtime constructed without holding it strongly, so
   * finalization stays the backstop if the handle is never called while an explicit release or
   * exposure still applies if collection happens before finalization runs.
   */
  charge(label: RuntimeBufferLabel, buffer: SharedArrayBuffer): BufferCharge | undefined
  admit(plan: ProcessPlan, origin?: ReservationOrigin): Ticket
  snapshot(): SharedMemorySnapshot
  check(
    plan: ProcessPlan,
  ):
    | { readonly kind: "admitted" }
    | { readonly kind: "refused"; readonly error: SharedMemoryAdmissionError }
  dispose(): void
}
export interface ReservationAllocator {
  buffer(shape: BufferShape): SharedArrayBuffer
  memory(shape: GroupMemoryShape): WebAssembly.Memory
}
const allocator: ReservationAllocator = {
  buffer(shape) {
    if (shape.kind === "fixed-buffer") return new SharedArrayBuffer(shape.length)
    const value: unknown = Reflect.construct(SharedArrayBuffer, [
      shape.initial,
      { maxByteLength: shape.maximum },
    ])
    if (!(value instanceof SharedArrayBuffer)) throw new TypeError("invalid shared buffer")
    return value
  },
  memory(shape) {
    const maximum = shape.kind === "fixed" ? shape.pages : shape.maximumPages
    return new WebAssembly.Memory({
      initial: shape.kind === "fixed" ? maximum : 1,
      maximum,
      shared: true,
    })
  },
}
function nativeSharedGuestMemory(plan: SharedGuestMemoryPlan): WebAssembly.Memory {
  return new WebAssembly.Memory({
    initial: plan.initialPages,
    maximum: plan.actualMaximumPages,
    shared: true,
  })
}
/** Firefox throws a plain string for some failed allocations, which no caller could retry by. */
function allocationError(error: unknown): unknown {
  if (typeof error !== "string" || !isFailedAllocation(error)) return error
  return new RangeError(error)
}
function declaredGuestBytes(guest: Extract<ProcessGuestPlan, { kind: "declared" }>): number {
  let total = 0
  for (const memory of guest.memories) total += memory.maximumPages * PAGE_BYTES
  return total
}
function guestBytes(platform: SharedMemoryPlatform, guest: ProcessGuestPlan): number {
  if (guest.kind !== "declared") return 0
  let total = 0
  for (const memory of guest.memories) {
    const counted =
      platform.kind === "unbounded" ||
      (memory.kind === "shared" ? platform.counts.sharedMemory : platform.counts.privateMemory)
    if (counted) total += memory.maximumPages * PAGE_BYTES
  }
  return total
}
function claimsSharedAlias(
  plan: ProcessPlan,
): plan is ProcessPlan & { readonly guest: Extract<ProcessGuestPlan, { kind: "shared-alias" }> } {
  return plan.guest.kind === "shared-alias"
}
function shapeKey(shape: GroupMemoryShape): string {
  return shape.kind === "fixed" ? `fixed:${shape.pages}` : `growable:${shape.maximumPages}`
}

/**
 * Whether disposal can return a charge at once, which needs proof that nothing maps or reaches
 * its backing. Admission headroom and the filesystem's capacity promise have no backing. A
 * group qualifies once retired (idle or awaiting collection) with every member exit proven.
 * A lane the runtime minted itself, with its slot table and cells, goes only to the runtime's
 * own Workers, all stopped, unless a group exit is still unproven. Any other buffer, control buffers from
 * the shared allocator included, may be reachable from a public bootstrap object, so it waits
 * for its receipt.
 */
function idlePoolEvictable(holder: Holder): boolean {
  return (
    holder.state === ChargeState.Idle &&
    holder.evict !== undefined &&
    !holder.exposed &&
    !holder.deferred &&
    !holder.unproven
  )
}

function idlePoolRefundable(holder: Holder): boolean {
  if (!idlePoolEvictable(holder)) return false
  return (
    holder.label === "control" ||
    holder.label === "filesystem-root" ||
    holder.label === "filesystem-slot-table"
  )
}

function refundable(holder: Holder, unprovenGroup: boolean): boolean {
  if (!holder.value && !holder.memory) return true
  if (holder.exposed || holder.deferred || holder.unproven) return false
  if (holder.label === "memory-group")
    return holder.state === ChargeState.Idle || holder.state === ChargeState.AwaitingCollection
  if (holder.scope === HolderScope.PROGRAM_BUFFER)
    return holder.state === ChargeState.AwaitingCollection && !unprovenGroup
  if (idlePoolRefundable(holder)) return !unprovenGroup
  if (
    holder.label === "filesystem-root" ||
    holder.label === "filesystem-slot-table" ||
    holder.label === "filesystem-cell"
  )
    return !unprovenGroup
  return false
}

/**
 * The part of the budget that memory may occupy after it stopped counting and before the engine
 * collected it.
 */
const UNCOLLECTED_SHARE = 1 / 2

/**
 * Whether a holder may stop counting before the engine collects it. That takes proof that no one
 * can read or write the backing again: every Worker that received it stopped, every other mapper
 * said it let go, no embedder got it, and the page dropped its own handles. `retire()` gives that
 * proof for a program's memory after its fence passed, and `ProgramBuffers.finished()` gives it
 * for guest-allocated pipe buffers after every physical Worker, owner, and kernel mapping settled.
 */
function finished(holder: Holder): boolean {
  if (
    (holder.scope !== HolderScope.SHARED_GUEST && holder.scope !== HolderScope.PROGRAM_BUFFER) ||
    holder.state !== ChargeState.AwaitingCollection
  )
    return false
  return !holder.exposed && !holder.deferred && !holder.unproven
}

export class SharedMemoryLedger {
  private next = 1
  private readonly holders = new ReservationHolders()
  private readonly sharedGuests: SharedGuestBackings
  private readonly runtimes = new Set<symbol>()
  private readonly runtimeProgramBuffers = new Map<symbol, ProgramBuffers>()
  private readonly weakReceipts = new Map<number, Holder>()
  private readonly capacityListeners = new Map<() => void, symbol>()
  private readonly values = new WeakMap<object, Holder>()
  private readonly headrooms = new WeakMap<Headroom, Holder>()
  /** Indivisible idle slab-pool eviction groups keyed by their registered `evict` callback. */
  private readonly idleEvictions = new Map<() => void, Set<Holder>>()
  /**
   * Page backing whose charge returned to admission before its collection receipt, on disposal or
   * because a new charge needed the room. The engine may still hold it, so a native refusal
   * counts it toward the cap it records.
   */
  private readonly uncollected = new Set<Holder>()
  /** Group memory wrappers already handed out, each with its own receipt. */
  private readonly exposedWrappers = new WeakSet<SharedArrayBuffer>()
  /** The controls every image of a shared backing's process generation shares when bounded. */
  private readonly processQuotas = new WeakMap<SharedGuestAliasRecord["backing"], ImageControl>()
  private readonly finalizer: { register(target: object, id: number): void }
  private ceiling: number | null = null
  private readonly contradictions: SharedMemoryContradiction[] = []
  constructor(
    private platform: SharedMemoryPlatform,
    private readonly allocations = allocator,
    finalizer: (receive: (id: number) => void) => { register(target: object, id: number): void } = (
      receive,
    ) => new FinalizationRegistry(receive),
    private readonly allocateSharedGuest = nativeSharedGuestMemory,
    private readonly prompt = new CollectionPrompt(),
  ) {
    validatePlatform(platform)
    this.finalizer = finalizer((id) => this.collectReceipt(id))
    this.sharedGuests = new SharedGuestBackings({
      isOpen: (runtime) => this.runtimes.has(runtime),
      construct: (runtime, shape, plan) =>
        this.construct(runtime, "guest-memory", shape, () => this.allocateSharedGuest(plan)),
      holderOf: (value) => this.values.get(value),
      registerReceipt: (holder, target) => this.registerReceipt(holder, target),
    })
  }
  private collectReceipt(id: number): void {
    const holder = this.weakReceipts.get(id)
    if (!holder) return
    this.weakReceipts.delete(id)
    holder.receipts--
    if (this.uncollected.has(holder)) {
      if (holder.receipts) return
      this.uncollected.delete(holder)
      this.prompt.collected()
      this.releasedCapacity(holder.chargedBytes)
      return
    }
    if (holder.receipts || holder.state === ChargeState.Debt || holder.deferred || holder.unproven)
      return
    if (
      (holder.scope === HolderScope.SHARED_GUEST || holder.scope === HolderScope.PROGRAM_BUFFER) &&
      holder.state !== ChargeState.AwaitingCollection
    )
      return
    const charged = this.holders.has(holder.id)
    this.reclaimIdleGroup(holder)
    this.holders.delete(holder)
    if (charged) this.releasedCapacity(holder.chargedBytes)
    if (holder.scope === HolderScope.SHARED_GUEST) {
      this.sharedGuests.forget(holder)
      this.prompt.collected()
      return
    }
    if (holder.scope === HolderScope.PROGRAM_BUFFER) this.prompt.collected()
  }

  private releasedCapacity(amount: number): void {
    if (amount <= 0 || !this.capacityListeners.size) return
    for (const notify of this.capacityListeners.keys()) notify()
  }

  openRuntime(platform: SharedMemoryPlatform): RuntimeReservations {
    validatePlatform(platform)
    // A later explicit override cannot erase debt or existing reservations.
    this.platform = platform
    const runtime = Symbol("waffle.runtime.reservations")
    this.runtimes.add(runtime)
    const programBuffers = new ProgramBuffers({
      finishHolder: (holder) => this.finishProgramBufferHolder(holder),
      markUnproven: (holder) => this.markProgramBufferUnproven(holder),
    })
    this.runtimeProgramBuffers.set(runtime, programBuffers)
    const idle = new Map<string, GroupBacking[]>()
    const sizing: ReservationSizing = {
      groupShape: (maximum) =>
        platform.kind === "bounded"
          ? { kind: "fixed", pages: pages(maximum ?? BOUNDED_GROUP_MAXIMUM_PAGES) }
          : { kind: "growable", maximumPages: pages(maximum ?? UNBOUNDED_GROUP_MAXIMUM_PAGES) },
    }
    const reservations: RuntimeReservations = {
      sizing,
      groups: {
        control: (length) =>
          this.construct(runtime, "control", { kind: "fixed-buffer", length: bytes(length) }, () =>
            this.allocations.buffer({ kind: "fixed-buffer", length: bytes(length) }),
          ),
        create: (shape, headroom) => this.group(runtime, idle, shape, headroom),
        retire: (backing, unmapped) => this.retireGroup(idle, backing, unmapped),
        expose: (backing, buffer) => this.exposeGroup(backing, buffer),
        failed: (backing) => this.debt(backing.memory),
      },
      sharedGuests: { create: (input) => this.sharedGuests.create(runtime, input) },
      programBuffers,
      buffer: (label, shape) =>
        this.construct(runtime, label, shape, () => this.allocations.buffer(shape)),
      reserveBuffers: (shapes, options) => this.reserveBuffers(runtime, shapes, options),
      dataCapacity: (root, amount) => this.promiseCapacity(runtime, root, amount),
      ownsBuffer: (label, buffer) => {
        const holder = this.values.get(buffer)
        return (
          holder?.runtime === runtime && holder.label === label && holder.state === ChargeState.Live
        )
      },
      expose: (buffer) => {
        const holder = this.values.get(buffer)
        if (holder?.runtime === runtime) this.exposeHolder(holder)
      },
      release: (label, buffer) => this.releaseProven(buffer, runtime, label),
      charge: (label, buffer) => this.bufferCharge(runtime, label, buffer),
      retainAlias: (original, alias, exposed) => {
        const holder = this.values.get(original)
        if (holder?.runtime !== runtime || this.holders.get(holder.id) !== holder) return false
        const existing = this.values.get(alias)
        if (existing && existing !== holder)
          throw new TypeError("Shared backing alias belongs to another reservation")
        if (exposed) holder.exposed = true
        if (existing === holder) return true
        this.values.set(alias, holder)
        this.registerReceipt(holder, alias)
        return true
      },
      admit: (plan, origin) => this.admit(runtime, plan, origin?.selfRollback),
      snapshot: () => this.snapshot(),
      check: (plan) => {
        try {
          const requested = this.planBytes(plan, this.validateSharedAlias(runtime, plan))
          if (this.roomFor(requested)) return { kind: "admitted" }
          const error = new SharedMemoryAdmissionError(this.refusal(requested))
          return { kind: "refused", error }
        } catch (error) {
          if (!(error instanceof SharedMemoryAdmissionError)) throw error
          return { kind: "refused", error }
        }
      },
      dispose: () => {
        idle.clear()
        this.disposeRuntime(runtime)
      },
    }
    return withRuntimeBudget(
      platform,
      (publish) => {
        if (!this.runtimes.has(runtime)) throw new Error("Reservation runtime is disposed")
        return this.holders.subscribe(runtime, publish)
      },
      (notify) => {
        if (!this.runtimes.has(runtime)) throw new Error("Reservation runtime is disposed")
        const listeners = this.capacityListeners
        listeners.set(notify, runtime)
        return () => listeners.delete(notify)
      },
      reservations,
    )
  }
  snapshot(): SharedMemorySnapshot {
    const reserved = this.holders.reservedBytes
    const budget = this.platform.kind === "bounded" ? this.platform.budgetBytes : null
    const effective = this.effectiveBudget()
    return {
      platform: this.platform,
      budgetBytes: budget,
      reservedBytes: reserved,
      availableBytes: effective === null ? null : Math.max(0, effective - reserved),
      awaitingReleaseBytes: this.total(ChargeState.AwaitingCollection),
      uncollectedBytes: this.uncollectedBytes(),
      debtBytes: this.total(ChargeState.Debt),
      effectiveBudgetBytes: effective,
      contradictions: this.contradictions.slice(),
      sharedGuests: this.sharedGuests.snapshots(),
      holders: Array.from(this.holders.values(), (holder) => ({
        label: holder.label,
        shape: holder.shape,
        scope: holder.scope,
        state: holder.state,
        declaredBytes: holder.declaredBytes,
        grownBytes:
          holder.memory?.deref()?.buffer.byteLength ?? holder.value?.deref()?.byteLength ?? null,
      })),
    }
  }
  private total(state: ChargeState): number {
    let total = 0
    for (const holder of this.holders.values())
      if (holder.state === state) total += holder.chargedBytes
    return total
  }
  private effectiveBudget(): number | null {
    if (this.platform.kind === "unbounded") return this.ceiling
    return Math.min(this.platform.budgetBytes, this.ceiling ?? Infinity)
  }
  /** Admit a new charge, or refuse it and change nothing. */
  private capacity(requested: number): void {
    const before = this.holders.reservedBytes
    const plan = this.roomFor(requested)
    if (!plan) {
      const refusal = this.refusal(requested)
      if (requested <= refusal.available + this.reclaimableBytes()) this.prompt.refused()
      throw new SharedMemoryAdmissionError(refusal)
    }
    if (!plan.length) return
    for (const item of plan) this.commitEviction(item)
    const newBytes = before - this.holders.reservedBytes
    this.prompt.uncount(newBytes, this.uncollectedBytes(), this.uncollectedLimit())
  }
  private commitEviction(item: EvictionPlanItem): void {
    if (item.kind === EvictionKind.FINISHED) {
      this.releaseOwned(item.holder)
      if (item.holder.scope === HolderScope.SHARED_GUEST) this.sharedGuests.forget(item.holder)
      return
    }
    for (const holder of item.holders) this.detachIdleEviction(holder)
    try {
      item.evict()
    } finally {
      for (const holder of item.holders) {
        if (this.holders.get(holder.id) === holder) this.releaseOwned(holder)
      }
    }
  }
  private evictableIdleGroup(
    evict: () => void,
  ): { readonly holders: readonly Holder[]; readonly totalBytes: number } | undefined {
    const members = this.idleEvictions.get(evict)
    if (!members || members.size === 0) return undefined
    const holders: Holder[] = []
    let totalBytes = 0
    for (const member of members) {
      if (this.holders.get(member.id) !== member || !idlePoolEvictable(member)) return undefined
      holders.push(member)
      totalBytes += member.chargedBytes
    }
    if (totalBytes <= 0) return undefined
    return { holders, totalBytes }
  }
  private evictionCandidate(
    holder: Holder,
    seenEvicts: ReadonlySet<() => void> | undefined,
  ):
    | {
        readonly item: EvictionPlanItem
        readonly totalBytes: number
        readonly evict?: () => void
      }
    | undefined {
    if (finished(holder)) {
      if (holder.chargedBytes <= 0) return undefined
      return { item: { kind: EvictionKind.FINISHED, holder }, totalBytes: holder.chargedBytes }
    }
    if (!idlePoolEvictable(holder)) return undefined
    const evict = holder.evict!
    if (seenEvicts?.has(evict)) return undefined
    const group = this.evictableIdleGroup(evict)
    if (!group) return undefined
    return {
      item: { kind: EvictionKind.IDLE_POOL, evict, holders: group.holders },
      totalBytes: group.totalBytes,
      evict,
    }
  }
  /**
   * Purely selects finished memories and evictable idle slab-pool entries to stop counting so that
   * `requested` fits within `UNCOLLECTED_SHARE`. Prefers oldest-first when feasible and falls back
   * to exact subset selection so mixed slab sizes never cause order-dependent ENOMEM. Performs zero
   * side effects so `check()` stays strictly pure; returns undefined if the charge cannot fit.
   */
  private roomFor(requested: number): readonly EvictionPlanItem[] | undefined {
    const budget = this.effectiveBudget()
    if (budget === null) return []
    const available = budget - this.holders.reservedBytes
    const missing = requested - available
    if (missing <= 0) return []
    const allowed = this.uncollectedLimit() - this.uncollectedBytes()
    if (missing > allowed) return undefined
    const candidates: EvictionCandidate[] = []
    let seenEvicts: Set<() => void> | undefined
    for (const holder of this.holders.values()) {
      const candidate = this.evictionCandidate(holder, seenEvicts)
      if (!candidate) continue
      if (candidate.evict) {
        seenEvicts ??= new Set()
        seenEvicts.add(candidate.evict)
      }
      if (candidate.totalBytes > allowed) continue
      candidates.push({ item: candidate.item, totalBytes: candidate.totalBytes })
    }
    return selectEvictionPlan(candidates, missing, allowed)
  }
  private reclaimableBytes(): number {
    let total = 0
    let seenEvicts: Set<() => void> | undefined
    for (const holder of this.holders.values()) {
      const candidate = this.evictionCandidate(holder, seenEvicts)
      if (!candidate) continue
      if (candidate.evict) {
        seenEvicts ??= new Set()
        seenEvicts.add(candidate.evict)
      }
      total += candidate.totalBytes
    }
    return total
  }
  private refusal(requested: number) {
    const budget = this.effectiveBudget() ?? Infinity
    return {
      kind: SharedMemoryRefusalKind.BUDGET,
      requested: bytes(requested),
      available: bytes(Math.max(0, budget - this.holders.reservedBytes)),
      budget: bytes(budget),
      awaitingRelease: bytes(this.total(ChargeState.AwaitingCollection)),
      uncollected: bytes(this.uncollectedBytes()),
    }
  }
  private record(
    runtime: symbol,
    label: HolderLabel,
    shape: ReservationShape,
    declaredBytes: number,
    chargedBytes: number,
    scope: Holder["scope"],
  ): Holder {
    const holder: Holder = {
      id: this.next++,
      runtime,
      label,
      shape,
      scope,
      declaredBytes,
      chargedBytes,
      state: ChargeState.Live,
      receipts: 0,
      exposed: false,
      deferred: false,
      unproven: false,
    }
    this.holders.add(holder)
    return holder
  }
  private bindBacking(holder: Holder, value: SharedArrayBuffer, memory?: WebAssembly.Memory): void {
    holder.value = new WeakRef(value)
    this.values.set(value, holder)
    if (memory) {
      holder.memory = new WeakRef(memory)
      this.values.set(memory, holder)
    }
    this.registerReceipt(holder, memory ?? value)
  }
  private promiseCapacity(runtime: symbol, root: SharedArrayBuffer, amount: number): () => void {
    const owner = this.values.get(root)
    if (
      owner?.runtime !== runtime ||
      owner.label !== "filesystem-root" ||
      owner.state !== ChargeState.Live
    )
      throw new TypeError("a capacity promise needs this runtime's live filesystem root")
    if (!Number.isSafeInteger(amount) || amount < 0) throw new RangeError("invalid capacity")
    if (!amount) return () => {}
    // The whole amount counts whatever the platform says about fixed buffers, as the growable
    // segment maxima it replaces did. It is its own holder: the root's record is untouched.
    this.capacity(amount)
    const holder = this.record(
      runtime,
      "filesystem-segment",
      { kind: "capacity-promise", bytes: bytes(amount) },
      amount,
      amount,
      HolderScope.RUNTIME,
    )
    try {
      this.registerReceipt(holder, root)
    } catch (error) {
      this.holders.delete(holder)
      throw error
    }
    return () => this.holders.delete(holder)
  }
  private reserveBuffers(
    runtime: symbol,
    shapes: readonly (BufferShape | GroupMemoryShape)[],
    options?: ReservationOrigin & { readonly plan?: ProcessPlan },
  ): AttachHeadroom {
    const plan = options?.plan
    if (!this.runtimes.has(runtime)) throw new Error("Reservation runtime is disposed")
    let charged = plan ? this.planBytes(plan, this.validateSharedAlias(runtime, plan)) : 0
    let declared = charged
    for (const shape of shapes) {
      declared += shapeBytes(shape)
      charged += chargeBytes(this.platform, shape)
    }
    this.capacity(charged)
    if (declared === 0 && charged === 0) {
      return {
        bytes: bytes(0),
        consume: <T>(attach: () => T): T => attach(),
        release: () => {},
      }
    }
    const holder = this.record(
      runtime,
      "headroom",
      { kind: "capacity-promise", bytes: bytes(declared) },
      declared,
      charged,
      HolderScope.TICKET,
    )
    let released = false
    const release = (transferring: boolean): void => {
      if (released) return
      released = true
      if (!this.holders.has(holder.id)) return
      this.holders.delete(holder)
      if (!transferring && !options?.selfRollback) this.releasedCapacity(charged)
    }
    return {
      bytes: bytes(charged),
      consume: <T>(attach: () => T): T => {
        if (released) return attach()
        return this.holders.transfer(() => {
          release(true)
          return attach()
        })
      },
      release: () => release(false),
    }
  }
  private headroom(runtime: symbol, shape: GroupMemoryShape): Headroom {
    const charged = chargeBytes(this.platform, shape)
    const value = Object.freeze({ bytes: bytes(charged) })
    this.headrooms.set(
      value,
      this.record(runtime, "headroom", shape, shapeBytes(shape), charged, HolderScope.TICKET),
    )
    return value
  }
  private release(headroom: Headroom | null): void {
    if (!headroom) return
    const holder = this.headrooms.get(headroom)
    if (!holder) return
    this.holders.delete(holder)
    this.headrooms.delete(headroom)
  }
  private construct<T extends SharedArrayBuffer | WebAssembly.Memory>(
    runtime: symbol,
    label: HolderLabel,
    shape: AllocationShape,
    create: () => T,
  ): T {
    const charged = chargeBytes(this.platform, shape)
    this.capacity(charged)
    const provisional = this.record(
      runtime,
      label,
      shape,
      shapeBytes(shape),
      charged,
      label === "memory-group" ? HolderScope.POOLED : HolderScope.RUNTIME,
    )
    let constructed = false
    try {
      const value = create()
      constructed = true
      const buffer = value instanceof WebAssembly.Memory ? value.buffer : value
      if (!(buffer instanceof SharedArrayBuffer)) throw new TypeError("shared backing required")
      this.bindBacking(provisional, buffer, value instanceof WebAssembly.Memory ? value : undefined)
      return value
    } catch (thrown) {
      if (constructed) {
        if (this.holders.has(provisional.id)) provisional.state = ChargeState.Debt
        throw thrown
      }
      this.holders.delete(provisional)
      const error = allocationError(thrown)
      if (!(error instanceof RangeError)) throw error
      if (charged === 0)
        throw new SharedMemoryAdmissionError({
          kind: SharedMemoryRefusalKind.UNCOUNTED_PLATFORM,
          label,
          requestedBytes: bytes(shapeBytes(shape)),
          cause: error,
        })
      this.contradiction(label, shapeBytes(shape))
      throw new SharedMemoryAdmissionError({
        kind: SharedMemoryRefusalKind.PLATFORM,
        label,
        cause: error,
      })
    }
  }
  private group(
    runtime: symbol,
    idle: Map<string, GroupBacking[]>,
    shape: GroupMemoryShape,
    headroom: Headroom | null,
  ): GroupBacking {
    const previous = idle.get(shapeKey(shape))?.pop()
    if (previous) {
      this.release(headroom)
      // Fixed initial memory is fully guest-addressable, including ungranted pages.
      const { buffer } = previous.memory
      new Uint8Array(buffer, 0, buffer.byteLength).fill(0)
      const holder = this.values.get(previous.memory)
      if (holder) holder.state = ChargeState.Live
      return previous
    }
    // Admission sees the provisional backing. Publish only after it succeeds or rolls back.
    const create = () => {
      this.release(headroom)
      return this.construct(runtime, "memory-group", shape, () => this.allocations.memory(shape))
    }
    const memory = headroom ? this.holders.transfer(create) : create()
    return shape.kind === "fixed"
      ? { kind: "fixed", memory, pages: shape.pages, exposed: false }
      : { kind: "growable", memory, maximumPages: shape.maximumPages, exposed: false }
  }
  private retireGroup(
    idle: Map<string, GroupBacking[]>,
    backing: GroupBacking,
    unmapped: boolean,
  ): void {
    const holder = this.values.get(backing.memory)
    if (!holder) return
    // Pool reuse keeps it: a later group's proofs say nothing about this one's Workers.
    if (!unmapped) holder.unproven = true
    if (holder.state !== ChargeState.Live) return
    if (backing.kind !== "fixed" || backing.exposed) {
      holder.state = ChargeState.AwaitingCollection
      return
    }
    holder.state = ChargeState.Idle
    const key = shapeKey(backing)
    const pool = idle.get(key) ?? []
    pool.push(backing)
    idle.set(key, pool)
  }
  private exposeGroup(backing: GroupBacking, buffer: SharedArrayBuffer): void {
    backing.exposed = true
    const holder = this.values.get(backing.memory)
    if (!holder || this.exposedWrappers.has(buffer)) return
    holder.exposed = true
    this.exposedWrappers.add(buffer)
    this.registerReceipt(holder, buffer)
  }
  private debt(value: object): void {
    const holder = this.values.get(value)
    if (holder) holder.state = ChargeState.Debt
  }
  /** What admitting a plan charges. */
  private planBytes(plan: ProcessPlan, alias?: SharedGuestAliasRecord): number {
    if (plan.guest.kind === "undeclared" && this.effectiveBudget() !== null)
      throw new SharedMemoryAdmissionError({
        kind: SharedMemoryRefusalKind.CONFIGURATION,
        configuration: "undeclared-module-memory",
      })
    const group = typeof plan.group === "object" ? chargeBytes(this.platform, plan.group.create) : 0
    return guestBytes(this.platform, plan.guest) + group + this.quotaHeadroom(plan, alias)
  }
  /** An image joining its process's bounded quota adds no control headroom of its own. */
  private quotaHeadroom(plan: ProcessPlan, alias?: SharedGuestAliasRecord): number {
    if (
      !plan.controls ||
      this.effectiveBudget() === null ||
      (alias && this.processQuotas.has(alias.backing))
    )
      return 0
    return this.controlCharge(CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES)
  }
  private admit(runtime: symbol, plan: ProcessPlan, selfRollback?: boolean): Ticket {
    const alias = this.validateSharedAlias(runtime, plan)
    this.capacity(this.planBytes(plan, alias))
    const amount = guestBytes(this.platform, plan.guest)
    const guest =
      plan.guest.kind === "declared"
        ? this.record(
            runtime,
            "guest-memory",
            { kind: "guest", memories: plan.guest.memories },
            declaredGuestBytes(plan.guest),
            amount,
            HolderScope.WORKER,
          )
        : undefined
    const group = typeof plan.group === "object" ? this.headroom(runtime, plan.group.create) : null
    const stopUnmaps = plan.group === GroupPlan.NONE
    let control: ImageControl
    try {
      control = this.controlGrant(runtime, plan.controls, stopUnmaps, alias)
    } catch (error) {
      this.release(group)
      if (guest) this.holders.delete(guest)
      throw error
    }
    let phase: Exclude<AliasAdmission, typeof AliasAdmission.Unclaimed> = AliasAdmission.Admitted
    let graphics: GraphicsControlRetention | undefined
    const release = () => this.release(group)
    const launched: LaunchedTicket = {
      controlAllocated: (buffer, meta) => control.receipt(buffer, meta),
      stopped: (unmapped = true) => {
        if (phase !== AliasAdmission.Launched) return
        if (alias && !alias.physicalStop) throw new Error("Shared alias requires physical stop")
        phase = AliasAdmission.Settled
        release()
        if (guest && (!stopUnmaps || unmapped)) this.holders.delete(guest)
        else if (guest) {
          guest.unproven = true
          guest.state = ChargeState.Debt
        }
        control.stopped(unmapped)
      },
      failed: () => {
        if (phase !== AliasAdmission.Launched) return
        phase = AliasAdmission.Settled
        release()
        if (alias) this.sharedGuests.fail(alias)
        if (guest) {
          guest.unproven = true
          guest.state = ChargeState.Debt
        }
        control.failed()
      },
    }
    if (alias) alias.admission = AliasAdmission.Admitted
    return {
      retainControlsForGraphics: () => {
        if (graphics) return graphics
        if (phase === AliasAdmission.Settled)
          throw new Error("Graphics retention must precede exposure")
        return (graphics = control.retain())
      },
      control: control.grant,
      group,
      get admission() {
        return phase
      },
      abort: () => {
        if (phase !== AliasAdmission.Admitted) return
        const before = this.holders.reservedBytes
        phase = AliasAdmission.Settled
        release()
        if (guest) this.holders.delete(guest)
        control.stopped(true)
        if (alias) {
          alias.admission = AliasAdmission.Settled
          alias.phase = AliasPhase.Aborted
        }
        if (!selfRollback) this.releasedCapacity(before - this.holders.reservedBytes)
      },
      launched: () => {
        if (phase === AliasAdmission.Admitted) {
          phase = AliasAdmission.Launched
          this.sharedGuests.bindTicket(alias, launched)
          release()
        }
        return launched
      },
    }
  }
  private controlCharge(length: number): number {
    return this.platform.kind === "bounded" &&
      !this.platform.counts.fixedBuffer &&
      !this.platform.counts.privateMemory
      ? 0
      : length
  }
  /**
   * An image's controls. Under a bounded policy the first image of a shared backing opens its
   * process generation's quota and every later image of that backing joins it. The backing's
   * safety fence settles that quota: no image's stop or launch abort does.
   */
  private controlGrant(
    runtime: symbol,
    enabled: boolean,
    stopUnmaps: boolean,
    alias?: SharedGuestAliasRecord,
  ): ImageControl {
    const joined = alias && this.processQuotas.get(alias.backing)
    if (joined) return joined
    const programBuffers = this.runtimeProgramBuffers.get(runtime)
    const counted = this.controlCharge(1) !== 0
    const charge = (length: number) => (counted ? length : 0)
    let retention: GraphicsControlRetention | undefined
    let receiptsStarted = false
    const retain = () => {
      if (!retention && receiptsStarted)
        throw new Error("Graphics enrollment must precede allocation receipts")
      if (!enabled) throw new Error("Graphics launch needs control accounting")
      retention ??= issueGraphicsRetention()
      return retention
    }
    if (!enabled || this.effectiveBudget() === null) {
      return this.unboundedControlGrant(
        runtime,
        enabled,
        stopUnmaps,
        charge,
        retain,
        () => retention !== undefined,
        () => {
          receiptsStarted = true
        },
        programBuffers,
      )
    }
    const quota = this.boundedQuota(
      runtime,
      stopUnmaps,
      () => {
        receiptsStarted = true
      },
      () => retention !== undefined,
      programBuffers,
    )
    const { grant, receipt } = quota
    if (!alias)
      return {
        retain,
        grant,
        receipt,
        stopped: (unmapped: boolean) => {
          // An unproven non-group Worker may still draw from its control grant and map its state.
          if (stopUnmaps && !unmapped) quota.retainAsDebt()
          else quota.settle()
        },
        failed: quota.retainAsDebt,
      }
    const shared: ImageControl = { retain, grant, receipt, stopped() {}, failed() {} }
    this.processQuotas.set(alias.backing, shared)
    this.sharedGuests.settleOnFence(alias, { passed: quota.settle, failed: quota.retainAsDebt })
    return shared
  }
  private boundedQuota(
    runtime: symbol,
    stopUnmaps: boolean,
    receiptStarted: () => void,
    hasRetention: () => boolean,
    programBuffers: ProgramBuffers | undefined,
  ): BoundedQuota {
    // The policy at admission decides what the quota and its consumed bytes charge, even when a
    // later runtime declares another policy before it settles.
    const counted = this.controlCharge(1) !== 0
    const charge = (length: number) => (counted ? length : 0)
    const shape: BufferShape = { kind: "fixed-buffer", length: bytes(CONTROL_GRANT_BYTES) }
    const stateShape: BufferShape = {
      kind: "fixed-buffer",
      length: bytes(CONTROL_GRANT_STATE_BYTES),
    }
    const holder = this.record(
      runtime,
      "guest-control",
      shape,
      CONTROL_GRANT_BYTES,
      charge(CONTROL_GRANT_BYTES),
      HolderScope.WORKER,
    )
    let state: SharedArrayBuffer
    try {
      state = this.construct(runtime, "control", stateShape, () =>
        this.allocations.buffer(stateShape),
      )
    } catch (error) {
      this.holders.delete(holder)
      throw error
    }
    const stateHolder = this.values.get(state)
    if (stateHolder) stateHolder.deferred = true
    const grant: SharedControlGrant = { kind: "bounded", state, limit: CONTROL_GRANT_BYTES }
    const seen = new WeakSet<SharedArrayBuffer>()
    const pendingKeys: string[] = []
    let closed = false
    let received = 0
    const settle = () => {
      this.holders.delete(holder)
      if (stateHolder) {
        stateHolder.deferred = false
        if (
          !stateHolder.receipts &&
          stateHolder.state !== ChargeState.Debt &&
          !stateHolder.unproven
        ) {
          this.holders.delete(stateHolder)
        }
      }
      // The grant's state word went only to Workers now stopped. Without exit proof (a memory
      // group member), a Worker may still map the word.
      if (stopUnmaps) this.releaseProven(state, runtime, "control")
      const consumed = consumedControlBytes(grant)
      const trackedBytes = this.settleBoundedProgramBuffers(
        runtime,
        stopUnmaps && !hasRetention(),
        programBuffers,
        pendingKeys,
        charge,
      )
      const residual = Math.max(0, consumed - trackedBytes)
      if (!residual) return
      const spent = this.record(
        runtime,
        "guest-control",
        { kind: "fixed-buffer", length: bytes(residual) },
        residual,
        charge(residual),
        HolderScope.WORKER,
      )
      spent.state = ChargeState.Debt
    }
    return {
      grant,
      receipt: (buffer, meta) => {
        receiptStarted()
        if (seen.has(buffer)) return
        seen.add(buffer)
        received += buffer.byteLength
        if (received > consumedControlBytes(grant))
          throw new TypeError("Control receipt exceeds charged allocations")
        if (
          stopUnmaps &&
          !hasRetention() &&
          programBuffers &&
          isValidProgramBufferMeta(buffer, meta)
        ) {
          const key = programBuffers.registerPending(meta, buffer)
          if (key !== undefined) pendingKeys.push(key)
        }
      },
      settle: () => {
        if (closed) return
        closed = true
        this.holders.transfer(settle)
      },
      retainAsDebt: () => {
        if (closed) return
        closed = true
        programBuffers?.discardPending(pendingKeys)
        pendingKeys.length = 0
        holder.unproven = true
        holder.state = ChargeState.Debt
        if (stateHolder && this.holders.get(stateHolder.id) === stateHolder) {
          stateHolder.unproven = true
          stateHolder.exposed = true
          stateHolder.deferred = false
          stateHolder.state = ChargeState.Debt
        }
      },
    }
  }
  private registerReceipt(holder: Holder, target: object): void {
    if (!Number.isSafeInteger(this.next)) throw new RangeError("Reservation identity exhausted")
    const id = this.next++
    holder.receipts++
    this.weakReceipts.set(id, holder)
    try {
      this.finalizer.register(target, id)
    } catch (error) {
      holder.state = ChargeState.Debt
      throw error
    }
  }
  private validateSharedAlias(
    runtime: symbol,
    plan: ProcessPlan,
  ): SharedGuestAliasRecord | undefined {
    if (!this.runtimes.has(runtime)) throw new Error("Reservation runtime is disposed")
    if (!claimsSharedAlias(plan)) return
    const alias = this.sharedGuests.reservedAlias(runtime, plan)
    if (!plan.controls || plan.group !== GroupPlan.NONE || !plan.connection)
      throw new TypeError("Shared guest images require independent controls and a connection")
    return alias
  }
  /**
   * The runtime calls this only after every Worker it started is physically stopped and its
   * filesystem stopped, so a charge returns now when its backing is provably unmapped and
   * unreachable, the way process exit unaccounts an address space at once. See `refundable`.
   * Everything else waits for its own proof: an exit receipt, a release or finalization.
   */
  private disposeRuntime(runtime: symbol): void {
    this.runtimes.delete(runtime)
    for (const [notify, owner] of this.capacityListeners) {
      if (owner === runtime) this.capacityListeners.delete(notify)
    }
    this.runtimeProgramBuffers.delete(runtime)
    this.holders.detach(runtime)
    this.sharedGuests.disposeRuntime(runtime)
    const owned = Array.from(this.holders.values()).filter(
      (holder) => holder.runtime === runtime && holder.scope !== HolderScope.SHARED_GUEST,
    )
    // A group not retired, or one whose stop failed, may still have a member whose native exit
    // is unproven (WebKit can keep a terminated Worker parked). That Worker may still map
    // anything the runtime posted to it.
    const unprovenGroup = owned.some(
      (holder) =>
        holder.label === "memory-group" &&
        (holder.state === ChargeState.Live || holder.state === ChargeState.Debt || holder.unproven),
    )
    const evicts = new Set<() => void>()
    for (const holder of owned) {
      if (holder.state === ChargeState.Debt) continue
      const evict = holder.evict
      const canRefund = refundable(holder, unprovenGroup)
      if (evict) {
        evicts.add(evict)
        this.detachIdleEviction(holder)
      }
      if (holder.scope === HolderScope.WORKER) holder.state = ChargeState.Debt
      else if (canRefund) this.releaseOwned(holder)
      else holder.state = ChargeState.AwaitingCollection
    }
    for (const evict of evicts) evict()
  }
  private unboundedControlGrant(
    runtime: symbol,
    enabled: boolean,
    stopUnmaps: boolean,
    charge: (length: number) => number,
    retain: () => GraphicsControlRetention,
    hasRetention: () => boolean,
    receiptStarted: () => void,
    programBuffers: ProgramBuffers | undefined,
  ): ImageControl {
    const trackedKeys: string[] = []
    const failTracked = () => {
      if (!programBuffers) return
      for (const key of trackedKeys.splice(0)) programBuffers.markKeyUnproven(key)
    }
    return {
      retain,
      grant: { kind: "unbounded" as const },
      stopped: (unmapped: boolean) => {
        if (stopUnmaps && !unmapped) failTracked()
      },
      failed: failTracked,
      receipt: (buffer: SharedArrayBuffer, meta?: ProgramBufferMeta) => {
        if (!enabled) return
        receiptStarted()
        const retained = hasRetention()
        const existing = this.values.get(buffer)
        if (existing) {
          if (retained) existing.state = ChargeState.Debt
          return
        }
        const tracked =
          stopUnmaps && !retained && programBuffers && isValidProgramBufferMeta(buffer, meta)
        const holder = this.record(
          runtime,
          "guest-control",
          { kind: "fixed-buffer", length: bytes(buffer.byteLength) },
          buffer.byteLength,
          charge(buffer.byteLength),
          tracked ? HolderScope.PROGRAM_BUFFER : HolderScope.RUNTIME,
        )
        if (tracked) {
          holder.deferred = true
          const key = programBuffers.registerHolder(meta, holder)
          if (key !== undefined) {
            trackedKeys.push(key)
            this.bindBacking(holder, buffer)
            return
          }
          holder.scope = HolderScope.RUNTIME
          holder.deferred = false
        }
        if (retained) holder.state = ChargeState.Debt
        this.bindBacking(holder, buffer)
      },
    }
  }
  private settleBoundedProgramBuffers(
    runtime: symbol,
    canSplit: boolean,
    programBuffers: ProgramBuffers | undefined,
    pendingKeys: string[],
    charge: (length: number) => number,
  ): number {
    if (!canSplit || !programBuffers) {
      programBuffers?.discardPending(pendingKeys)
      pendingKeys.length = 0
      return 0
    }
    const entries = programBuffers.takePending(pendingKeys)
    pendingKeys.length = 0
    const refundFinished = !this.runtimes.has(runtime) && !this.hasUnprovenGroup(runtime)
    let trackedBytes = 0
    for (const entry of entries) {
      trackedBytes += entry.bytes
      const bufHolder = this.record(
        runtime,
        "guest-control",
        { kind: "fixed-buffer", length: bytes(entry.bytes) },
        entry.bytes,
        charge(entry.bytes),
        HolderScope.PROGRAM_BUFFER,
      )
      if (entry.exposed || programBuffers.isExposed) bufHolder.exposed = true
      this.bindBacking(bufHolder, entry.buffer)
      if (entry.unproven) {
        bufHolder.unproven = true
        bufHolder.exposed = true
        bufHolder.state = ChargeState.Debt
        continue
      }
      if (entry.finished) {
        bufHolder.state = ChargeState.AwaitingCollection
        if (!bufHolder.exposed && refundFinished) this.releaseOwned(bufHolder)
        continue
      }
      bufHolder.deferred = true
      bufHolder.state = ChargeState.Debt
      programBuffers.bindHolder(entry.key, bufHolder)
    }
    return trackedBytes
  }
  private hasUnprovenGroup(runtime: symbol): boolean {
    for (const holder of this.holders.values()) {
      if (holder.runtime !== runtime || holder.label !== "memory-group") continue
      if (holder.state === ChargeState.Live || holder.state === ChargeState.Debt || holder.unproven)
        return true
    }
    return false
  }
  private finishProgramBufferHolder(holder: Holder): void {
    if (this.holders.get(holder.id) !== holder || holder.unproven) return
    holder.deferred = false
    holder.state = ChargeState.AwaitingCollection
    if (
      !holder.exposed &&
      (this.effectiveBudget() === null ||
        (!this.runtimes.has(holder.runtime) && !this.hasUnprovenGroup(holder.runtime)))
    ) {
      this.releaseOwned(holder)
      return
    }
    if (holder.receipts === 0) {
      this.holders.delete(holder)
      this.prompt.collected()
    }
  }
  private markProgramBufferUnproven(holder: Holder): void {
    if (this.holders.get(holder.id) !== holder) return
    holder.unproven = true
    holder.exposed = true
    holder.deferred = false
    holder.state = ChargeState.Debt
  }
  /** An exact runtime's later unmapping proof can retire its charge after ledger disposal. */
  private releaseProven(buffer: SharedArrayBuffer, runtime?: symbol, label?: HolderLabel): void {
    const holder = this.values.get(buffer)
    if (holder) this.releaseHolder(holder, runtime, label)
  }
  private detachIdleEviction(holder: Holder): void {
    const evict = holder.evict
    if (!evict) return
    holder.evict = undefined
    const group = this.idleEvictions.get(evict)
    if (!group) return
    group.delete(holder)
    if (group.size === 0) this.idleEvictions.delete(evict)
  }
  private reclaimIdleGroup(holder: Holder): void {
    const evict = holder.evict
    if (!evict) return
    const siblings = Array.from(this.idleEvictions.get(evict) ?? [holder])
    for (const member of siblings) {
      this.detachIdleEviction(member)
      if (member.state === ChargeState.Idle) member.state = ChargeState.Live
    }
    evict()
  }
  private deferHolder(holder: Holder): void {
    if (this.holders.get(holder.id) !== holder) return
    holder.deferred = true
    this.reclaimIdleGroup(holder)
  }
  private unprovenHolder(holder: Holder): void {
    if (this.holders.get(holder.id) !== holder) return
    holder.unproven = true
    holder.exposed = true
    holder.deferred = false
    holder.state = ChargeState.Debt
    this.reclaimIdleGroup(holder)
  }
  private exposeHolder(holder: Holder): void {
    holder.exposed = true
    const evict = holder.evict
    if (!evict) return
    const siblings = Array.from(this.idleEvictions.get(evict) ?? [holder])
    for (const member of siblings) {
      this.detachIdleEviction(member)
      if (member === holder) member.state = ChargeState.AwaitingCollection
      else if (member.state === ChargeState.Idle) member.state = ChargeState.Live
    }
    evict()
    for (const member of siblings) {
      if (member !== holder && !member.exposed && this.holders.get(member.id) === member) {
        this.releaseOwned(member)
      }
    }
  }
  private idleHolder(holder: Holder, runtime: symbol, evict: () => void): boolean {
    if (!this.runtimes.has(runtime) || this.holders.get(holder.id) !== holder) return false
    if (holder.state !== ChargeState.Live || holder.evict !== undefined) return false
    if (holder.exposed || holder.deferred || holder.unproven) return false
    holder.state = ChargeState.Idle
    holder.evict = evict
    let group = this.idleEvictions.get(evict)
    if (!group) {
      group = new Set()
      this.idleEvictions.set(evict, group)
    }
    group.add(holder)
    return true
  }
  private reclaimHolder(holder: Holder, runtime: symbol): boolean {
    if (!this.runtimes.has(runtime) || this.holders.get(holder.id) !== holder) return false
    if (!idlePoolEvictable(holder)) return false
    this.detachIdleEviction(holder)
    holder.state = ChargeState.Live
    return true
  }
  private bufferCharge(
    runtime: symbol,
    label: RuntimeBufferLabel,
    buffer: SharedArrayBuffer,
  ): BufferCharge | undefined {
    const holder = this.values.get(buffer)
    if (!holder || holder.runtime !== runtime || holder.label !== label) return undefined
    const holders = this.holders
    return {
      get charged() {
        return holders.get(holder.id) === holder
      },
      get deferred() {
        return holders.get(holder.id) === holder && holder.deferred
      },
      get pooled() {
        return (
          holders.get(holder.id) === holder &&
          holder.state === ChargeState.Idle &&
          holder.evict !== undefined
        )
      },
      expose: () => this.exposeHolder(holder),
      defer: () => this.deferHolder(holder),
      undefer: () => {
        if (holders.get(holder.id) !== holder) return
        holder.deferred = false
        if (!holder.receipts && holder.state !== ChargeState.Debt && !holder.unproven)
          holders.delete(holder)
      },
      unproven: () => this.unprovenHolder(holder),
      idle: (evict) => this.idleHolder(holder, runtime, evict),
      reclaim: () => this.reclaimHolder(holder, runtime),
      release: () => this.releaseHolder(holder, runtime, label),
    }
  }
  private releaseHolder(holder: Holder, runtime?: symbol, label?: HolderLabel): void {
    if (holder.exposed || holder.unproven || this.holders.get(holder.id) !== holder) return
    if (runtime !== undefined && holder.runtime !== runtime) return
    if (label !== undefined && holder.label !== label) return
    const awaitingProof = runtime !== undefined && holder.state === ChargeState.AwaitingCollection
    const idlePooled = holder.state === ChargeState.Idle && holder.evict !== undefined
    if (holder.state !== ChargeState.Live && !awaitingProof && !idlePooled) return
    if (idlePooled) this.reclaimIdleGroup(holder)
    if (this.holders.get(holder.id) !== holder) return
    holder.deferred = false
    this.releaseOwned(holder)
  }
  private releaseOwned(holder: Holder): void {
    this.reclaimIdleGroup(holder)
    this.holders.delete(holder)
    holder.state = ChargeState.AwaitingCollection
    // Only page-constructed backing can outlive the release; a promise or headroom has none.
    if (holder.receipts && (holder.value || holder.memory)) this.uncollected.add(holder)
  }
  private uncollectedLimit(): number {
    return (this.effectiveBudget() ?? Infinity) * UNCOLLECTED_SHARE
  }
  private uncollectedBytes(): number {
    let total = 0
    for (const holder of this.uncollected) total += holder.chargedBytes
    return total
  }
  private contradiction(label: HolderLabel, requestedBytes: number): void {
    const budget = this.effectiveBudget()
    // An uncapped unbounded page records nothing: one refused oversized request, such as a
    // 4 GiB growable group, must not cap every later allocation.
    if (budget === null) return
    // Backing the engine has not reclaimed yet still occupies it, so it counts toward the cap:
    // once collected, its bytes return below the cap instead of being lost to it.
    const totalChargedBytesAfterRefund = this.holders.reservedBytes + this.uncollectedBytes()
    this.ceiling = Math.min(budget, totalChargedBytesAfterRefund)
    this.contradictions.push(Object.freeze({ label, requestedBytes, totalChargedBytesAfterRefund }))
  }
}
const pageLedgerKey = Symbol.for("waffle.shared-memory.ledger")
const host = globalThis as typeof globalThis & { [pageLedgerKey]?: SharedMemoryLedger }
export function pageSharedMemoryLedger(platform: SharedMemoryPlatform): SharedMemoryLedger {
  validatePlatform(platform)
  return (host[pageLedgerKey] ??= new SharedMemoryLedger(platform))
}
