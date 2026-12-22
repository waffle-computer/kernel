import { FilesystemError } from "../core/filesystem.js"
import { MessageChannelConstructor } from "../proc/intrinsics/host.js"
import { isVfsErrnoError } from "../vfs/errno.js"
import type { ExecSelection, ExecSnapshot } from "../vfs/kernel/exec-successor.js"
import type { ImageRecord } from "../vfs/kernel/image-record.js"
import type { SignalfdMaskHandler, VfsWorkerHostClient } from "../vfs/worker/host-client.js"
import type { SharedFsParkRegistry } from "../vfs/worker/park-registry.js"
import { createSocketKernelBridge } from "../vfs/worker/socket-bridge.js"
import { SocketEpollPageBridge } from "../vfs/worker/socket-epoll-bridge.js"
import type { ContextKey } from "../vfs/types.js"
import type { OwnedKernelInit } from "../vfs/worker/protocol.js"
import { reservationUpdates, runtimeBudgetBytes } from "../memory/runtime-budget.js"
import { allocateSharedControl } from "../memory/control.js"
import { bytes, type BufferCharge, type RuntimeReservations } from "../memory/reservations.js"
import { IdleSlabPool, type SlabPoolClock } from "../memory/slab-pool.js"
import {
  VFS_CELL_BYTES,
  VFS_LANE_BYTES,
  VFS_SLOT_TABLE_BYTES,
  VfsBacking,
  beginLaneAttach,
  createIdentityAllocator,
  createOwnerStatesBuffer,
  createProcessVfsIdentity,
  createSpawnedVfsIdentity,
  fsErrno,
  isVfsIdentityRevoked,
  isVfsTemplateRevoked,
  laneTargetGeneration,
  revokeVfsIdentity,
  wakeVfsLaneLost,
  type VfsConnection,
  type SharedBufferAllocator,
  type VfsIdentity,
  type VfsIdentityBackings,
} from "../vfs/runtime-bridge.js"
import { EVENT_NOTIFY_BYTES } from "../vfs/transport/lane-layout.js"
import type { TaskBinding } from "../vfs/kernel/task-binding.js"
import { RollbackError } from "./rollback-error.js"

interface SuccessorParkHold {
  readonly sab: SharedArrayBuffer
  release(): void
  unproven(): void
  expose(): void
}

interface SpawnedChildLane {
  readonly rootPid?: number | undefined
  readonly contextKey: ContextKey
  readonly cloned: boolean
  readonly parentContextKey: ContextKey
  readonly task: TaskBinding
  readonly image?: ImageRecord
  readonly parentCaller: VfsIdentity["caller"]
  readonly retiresChildContextKey?: ContextKey
  readonly cwd?: string
}

interface StagedSuccessorLane {
  readonly identity: VfsIdentity
  publish(): void
  rollback(spare?: boolean): Promise<void>
}

interface ReservedSuccessorLane {
  readonly identity: VfsIdentity
  readonly kernelFds: readonly number[]
  readonly stagedCwd?: string | null
  populate(): Promise<ExecSnapshot | undefined>
  publish(): void | Promise<void>
  rollback(): Promise<void>
}

export interface ChargedLane {
  readonly charge: BufferCharge
  /** Non-owning reference so proven-unmapped backings can be zeroed and pooled without pinning GC. */
  readonly ref?: WeakRef<SharedArrayBuffer>
  /** Strong pin while the kernel may still map this lane; avoids premature GC receipts. */
  pinned?: SharedArrayBuffer
  /** Guest Worker may still map this backing until `releaseLanes` proves or abandons exit. */
  deferred?: boolean
}

/** A context's charged lanes and slot table, and the kernel's release of that context. */
export interface ChargedLanes {
  readonly lanes: Map<number, ChargedLane>
  /** The context's slot table charge alone, separate from its own section and revocation cells. */
  slotTable?: ChargedLane
  ownerMappings?: number
  afterOwnerDrop?: () => void
  /** Those cells' own charges: no kernel receives them, so exposure to one never holds them. */
  cells?: readonly BufferCharge[]
  kernel?: Promise<void>
  kernelReleased?: boolean
  /** Survives disposal so a late positive exit proof still lifts the guest hold on exposed backings. */
  exposed?: boolean
}

export interface ContextLaneRecycler {
  readonly lane: (entry: ChargedLane) => void
  readonly slotTable: (entry: ChargedLane) => void
}

function zeroBuffer(sab: SharedArrayBuffer): void {
  new Uint8Array(sab, 0, sab.byteLength).fill(0)
}

/** An identity's own section and revocation cells; `revocations[0]` is the runtime's. */
export function ownCells(identity: VfsIdentity): SharedArrayBuffer[] {
  return [identity.sections].concat(identity.revocations.slice(1))
}

/** The slot table's own charge, kept separate from the identity's own section and revocation cells. */
export function chargeContext(
  reservations: RuntimeReservations,
  identity: VfsIdentity,
): { readonly charge: BufferCharge; readonly cells: readonly BufferCharge[] } | undefined {
  const slotTable = reservations.charge("filesystem-slot-table", identity.slotTable)
  if (!slotTable) return undefined
  const cells = ownCells(identity).flatMap(
    (cell) => reservations.charge("filesystem-cell", cell) ?? [],
  )
  return { charge: slotTable, cells }
}

/**
 * An identity's backings from the page's ledger. A rolled-back backing that came from a spare
 * pool returns to it if the pool is still open and has room.
 */
function ledgerBackings(
  reservations: RuntimeReservations,
  lanePool: IdleSlabPool<SharedArrayBuffer>,
  slotTablePool: IdleSlabPool<SharedArrayBuffer>,
): VfsIdentityBackings {
  const fixed = (length: number) => ({ kind: "fixed-buffer" as const, length: bytes(length) })
  let laneFromSpare = false
  let slotTableFromSpare = false
  return {
    allocateLane: () => {
      const spare = lanePool.take()
      laneFromSpare = spare !== undefined
      return spare ?? reservations.buffer("filesystem-root", fixed(VFS_LANE_BYTES))
    },
    allocateSlotTable: () => {
      const spare = slotTablePool.take()
      slotTableFromSpare = spare !== undefined
      return spare ?? reservations.buffer("filesystem-slot-table", fixed(VFS_SLOT_TABLE_BYTES))
    },
    allocateCell: () => reservations.buffer("filesystem-cell", fixed(VFS_CELL_BYTES)),
    rollback: (sab, kind) => {
      if (kind === VfsBacking.Cell) return reservations.release("filesystem-cell", sab)
      if (kind === VfsBacking.SlotTable) {
        if (!slotTableFromSpare) return reservations.release("filesystem-slot-table", sab)
        const charge = reservations.charge("filesystem-slot-table", sab)
        if (!charge) return reservations.release("filesystem-slot-table", sab)
        slotTablePool.offer(sab, [charge], zeroBuffer)
        return
      }
      if (!laneFromSpare) return reservations.release("filesystem-root", sab)
      const charge = reservations.charge("filesystem-root", sab)
      if (!charge) return reservations.release("filesystem-root", sab)
      lanePool.offer(sab, [charge], zeroBuffer)
    },
  }
}

/**
 * The identity counter, owner-state table and runtime revocation one filesystem shares with
 * every identity, and their ledger charges. Without a ledger they come from the realm's
 * installed allocator, if any.
 */
export class FilesystemBuffers {
  private readonly charges: BufferCharge[] = []
  private storageCalls?: SharedArrayBuffer
  // The kernel alone maps this view. A guest's failed exit cannot strand it as debt.
  private publication?: {
    readonly view: BigUint64Array<SharedArrayBuffer>
    readonly charge: BufferCharge
    readonly unsubscribe: () => void
  }

  constructor(
    private readonly reservations: RuntimeReservations | undefined,
    private readonly exposeOnDelivery: boolean,
  ) {
    if (!reservations) return
    const subscribe = reservationUpdates(reservations)
    if (!subscribe) return
    const buffer = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(BigUint64Array.BYTES_PER_ELEMENT),
    })
    try {
      const charge = reservations.charge("control", buffer)
      if (!charge) throw new Error("Missing reservation for kernel memory reporting")
      const view = new BigUint64Array(buffer)
      const unsubscribe = subscribe((total) => Atomics.store(view, 0, BigInt(total)))
      this.publication = { view, charge, unsubscribe }
    } catch (error) {
      reservations.release("control", buffer)
      throw error
    }
  }

  kernelMemory(): Pick<OwnedKernelInit, "memoryBytes" | "reservedBytes"> {
    if (!this.reservations) return {}
    const memoryBytes = runtimeBudgetBytes(this.reservations)
    if (memoryBytes === null) return {}
    if (!this.publication) return { memoryBytes }
    return { memoryBytes, reservedBytes: this.publication.view }
  }

  releaseKernelMemory(sent: boolean): void {
    const publication = this.publication
    if (!publication) return
    publication.unsubscribe()
    this.publication = undefined
    if (sent && this.exposeOnDelivery) publication.charge.expose()
    else publication.charge.release()
  }

  allocator(label: "control" | "owner-states"): SharedBufferAllocator {
    const reservations = this.reservations
    if (!reservations) return allocateSharedControl
    return (length) => {
      const sab = reservations.buffer(label, { kind: "fixed-buffer", length: bytes(length) })
      const charge = reservations.charge(label, sab)
      if (charge) this.charges.push(charge)
      return sab
    }
  }

  /** Where the filesystem's OPFS I/O Workers count their settled storage calls, once it has one. */
  storageCallCount(): SharedArrayBuffer {
    return (this.storageCalls ??= this.allocator("control")(Int32Array.BYTES_PER_ELEMENT))
  }

  /** How many storage calls have settled. */
  settledStorageCalls(): number {
    return this.storageCalls ? Atomics.load(new Int32Array(this.storageCalls), 0) : 0
  }

  /** Startup failed before any Worker received them. */
  releaseUnpublished(): void {
    this.releaseKernelMemory(false)
    for (const charge of this.charges) charge.release()
  }

  /** A Worker that mapped them has an unproven exit: they stay charged as debt. */
  unproven(): void {
    for (const charge of this.charges) charge.unproven()
  }

  /** Allocate the four per-filesystem shared control backings under this buffer set's charges. */
  createCoreBackings(): SharedFilesystemCoreBackings {
    const control = this.allocator("control")
    return {
      allocator: createIdentityAllocator(control),
      ownerStates: createOwnerStatesBuffer(this.allocator("owner-states")),
      rootRevocation: control(VFS_CELL_BYTES),
      eventNotify: control(EVENT_NOTIFY_BYTES),
    }
  }
}

export interface SharedFilesystemCoreBackings {
  readonly allocator: SharedArrayBuffer
  readonly ownerStates: SharedArrayBuffer
  readonly rootRevocation: SharedArrayBuffer
  readonly eventNotify: SharedArrayBuffer
}

/**
 * Ledger lane charge handles by the context whose Workers they were posted to, with which
 * contexts' lanes left the runtime. Each buffer stays pinned only while the kernel may still map
 * it, so finalization stays the backstop once the kernel lets go. `take` hands a context's charges
 * back once its Workers have physically stopped.
 */
export class ContextLaneCharges {
  private readonly byContext = new Map<ContextKey, ChargedLanes>()
  /**
   * Contexts whose lanes left the runtime through a public handle. Their lanes, and an exec
   * successor's, keep their charges until their own receipts.
   */
  private readonly exposedContexts = new Set<number>()
  /**
   * Contexts with a lane posted to an embedder's kernel Worker, which keeps what it is posted: those
   * lanes are never refunded or reused. Unlike exposure, an exec successor does not inherit it; its
   * own lane joins once that lane is posted.
   */
  private readonly postedContexts = new Set<number>()
  /**
   * One-way: the runtime handed its process service to embedder code, which can reach any
   * lane. From then on every lane, live or later, keeps its charge until its receipt.
   */
  private lanesHandedOut = false

  get handedOut(): boolean {
    return this.lanesHandedOut
  }

  get(contextKey: ContextKey): ChargedLanes | undefined {
    return this.byContext.get(contextKey)
  }

  /** `context` was exposed through a public handle. */
  exposed(contextKey: ContextKey): boolean {
    return this.exposedContexts.has(contextKey)
  }

  /** Record `identity`'s lane charge, and its context's slot table charge if it has none yet. */
  record(
    identity: VfsIdentity,
    charge: BufferCharge | undefined,
    context: ReturnType<typeof chargeContext>,
  ): void {
    const charged: ChargedLanes = this.byContext.get(identity.contextKey) ?? { lanes: new Map() }
    pruneDetachedLanes(charged)
    if (charge) charged.lanes.set(identity.laneId, { charge, ref: new WeakRef(identity.sab) })
    if (context && !charged.slotTable) {
      charged.slotTable = { charge: context.charge, ref: new WeakRef(identity.slotTable) }
      charged.cells = context.cells
    }
    this.byContext.set(identity.contextKey, charged)
    if (this.lanesHandedOut || this.exposedContexts.has(identity.contextKey) || charged.exposed) {
      charged.exposed = true
      charge?.expose()
      context?.charge.expose()
      for (const cell of context?.cells ?? []) cell.expose()
    }
  }

  canRefund(contextKey: ContextKey): boolean {
    return (
      !this.lanesHandedOut &&
      !this.exposedContexts.has(contextKey) &&
      !this.postedContexts.has(contextKey) &&
      !this.byContext.get(contextKey)?.exposed
    )
  }

  /** Main and secondary registrations can outlive each other and the guest's own stop. */
  retainSlots(context: ContextKey): (proven: boolean) => void {
    const charged = this.byContext.get(context)
    if (!charged?.slotTable) return () => {}
    deferLane(charged.slotTable)
    for (const cell of charged.cells ?? []) cell.defer()
    charged.ownerMappings = (charged.ownerMappings ?? 0) + 1
    return (proven) => {
      if (!proven) {
        charged.slotTable?.charge.unproven()
        for (const cell of charged.cells ?? []) cell.unproven()
        return
      }
      if (--charged.ownerMappings! !== 0) return
      const finish = charged.afterOwnerDrop
      charged.afterOwnerDrop = undefined
      finish?.()
    }
  }

  /** A guest Worker maps `identity`'s lane and slot table now: hold them until it is detached. */
  deferGuest(identity: VfsIdentity): void {
    const charged = this.byContext.get(identity.contextKey)
    deferLane(charged?.lanes.get(identity.laneId))
    deferLane(charged?.slotTable)
    for (const cell of charged?.cells ?? []) cell.defer()
  }

  /**
   * The kernel confirmed `laneId` is unmapped (or never attached it). Clear its strong pin so
   * page wrappers can be collected. Return or recycle its bytes only when the guest itself is
   * detached (`guestStopped`), never on a kernel attach refusal alone; a lane that left the
   * runtime waits for its receipt.
   */
  unpin(
    contextKey: ContextKey,
    laneId: number,
    guestStopped: boolean,
    recycleLane?: (entry: ChargedLane) => void,
  ): void {
    const charged = this.byContext.get(contextKey)
    if (!charged) return
    const entry = charged.lanes.get(laneId)
    if (entry) {
      entry.pinned = undefined
      if (guestStopped) this.finishUnpinnedLane(contextKey, laneId, charged, entry, recycleLane)
    }
    if (charged.lanes.size === 0 && !charged.slotTable && !charged.kernel) {
      this.byContext.delete(contextKey)
    }
  }

  private finishUnpinnedLane(
    contextKey: ContextKey,
    laneId: number,
    charged: ChargedLanes,
    entry: ChargedLane,
    recycleLane?: (entry: ChargedLane) => void,
  ): void {
    if (entry.deferred) {
      entry.deferred = false
      entry.charge.undefer()
    }
    if (this.canRefund(contextKey)) {
      if (recycleLane) recycleLane(entry)
      else entry.charge.release()
    }
    charged.lanes.delete(laneId)
  }

  /** Pin `identity`'s lane and slot table while the kernel may still map them. */
  pinPosted(identity: VfsIdentity): void {
    const charged = this.byContext.get(identity.contextKey)
    const entry = charged?.lanes.get(identity.laneId)
    if (entry) entry.pinned = identity.sab
    if (charged?.slotTable) charged.slotTable.pinned = identity.slotTable
  }

  /** `context`'s lane was posted to an embedder's kernel Worker, which keeps it. */
  postedToEmbedder(contextKey: ContextKey): void {
    const charged = this.byContext.get(contextKey)
    if (charged) charged.exposed = true
    this.postedContexts.add(contextKey)
  }

  /** Every lane is reachable from embedder code from now on; false if that was already so. */
  handOut(): boolean {
    if (this.lanesHandedOut) return false
    this.lanesHandedOut = true
    return true
  }

  contexts(): IterableIterator<number> {
    return this.byContext.keys()
  }

  /** `context`'s lanes, later ones included, keep their charges until their receipts. */
  expose(contextKey: ContextKey): void {
    this.exposedContexts.add(contextKey)
    const charged = this.byContext.get(contextKey)
    if (!charged) return
    charged.exposed = true
    for (const lane of charged.lanes.values()) lane.charge.expose()
    charged.slotTable?.charge.expose()
    for (const cell of charged.cells ?? []) cell.expose()
  }

  /** Forget `context`'s charges and hand them back. */
  takeCharges(contextKey: ContextKey): ChargedLanes | undefined {
    const charged = this.byContext.get(contextKey)
    this.byContext.delete(contextKey)
    return charged
  }

  /** Forget `context` entirely: its charges, and whether its lanes left the runtime. */
  take(contextKey: ContextKey): {
    readonly charged: ChargedLanes | undefined
    readonly leftRuntime: boolean
  } {
    const charged = this.takeCharges(contextKey)
    const exposed = this.exposedContexts.delete(contextKey)
    const posted = this.postedContexts.delete(contextKey)
    return { charged, leftRuntime: this.lanesHandedOut || exposed || posted }
  }

  /** Disposal began: no context is exposed or posted any more. */
  clearExposure(): void {
    this.exposedContexts.clear()
    this.postedContexts.clear()
  }

  /**
   * The kernel stopped. Keep non-root charge handles, unpinned, so a late guest exit proof can
   * still refund them.
   */
  kernelStopped(rootContext: number): void {
    this.byContext.delete(rootContext)
    for (const charged of this.byContext.values()) {
      for (const lane of charged.lanes.values()) lane.pinned = undefined
      if (charged.slotTable) charged.slotTable.pinned = undefined
    }
  }

  /** Settle all lane and slot-table charges for a stopped context once its Workers exit. */
  settleRelease(
    contextKey: ContextKey,
    unmapped: boolean,
    filesystemBuffers: FilesystemBuffers,
    releaseOnKernel: (charged: ChargedLanes, release: () => void) => void,
    recycle?: ContextLaneRecycler,
  ): void {
    const { charged, leftRuntime } = this.take(contextKey)
    if (!unmapped) {
      for (const lane of charged?.lanes.values() ?? []) lane.charge.unproven()
      charged?.slotTable?.charge.unproven()
      for (const cell of charged?.cells ?? []) cell.unproven()
      filesystemBuffers.unproven()
      return
    }
    if (!charged) return
    if (leftRuntime || charged.exposed) {
      for (const lane of charged.lanes.values()) lane.charge.undefer()
      afterSlotDrop(charged, () => {
        charged.slotTable?.charge.undefer()
        releaseCells(charged.cells)
      })
      return
    }
    releaseOnKernel(charged, () => {
      settlePrivateLanes(charged, recycle)
      afterSlotDrop(charged, () => settlePrivateSlotTable(charged, recycle))
    })
  }
}

function releaseCells(cells: readonly BufferCharge[] | undefined): void {
  for (const cell of cells ?? []) {
    cell.undefer()
    cell.release()
  }
}

function settlePrivateLanes(charged: ChargedLanes, recycle: ContextLaneRecycler | undefined): void {
  for (const lane of charged.lanes.values()) {
    lane.charge.undefer()
    if (recycle) recycle.lane(lane)
    else lane.charge.release()
  }
}

function settlePrivateSlotTable(
  charged: ChargedLanes,
  recycle: ContextLaneRecycler | undefined,
): void {
  releaseCells(charged.cells)
  if (!charged.slotTable) return
  charged.slotTable.charge.undefer()
  if (recycle) recycle.slotTable(charged.slotTable)
  else charged.slotTable.charge.release()
}

function afterSlotDrop(charged: ChargedLanes, finish: () => void): void {
  if (charged.ownerMappings) charged.afterOwnerDrop = finish
  else finish()
}

function pruneDetachedLanes(charged: ChargedLanes): void {
  for (const [laneId, lane] of charged.lanes) {
    if (!lane.pinned && !lane.charge.charged) charged.lanes.delete(laneId)
  }
  if (charged.slotTable && !charged.slotTable.pinned && !charged.slotTable.charge.charged) {
    charged.slotTable = undefined
  }
}

function deferLane(entry: ChargedLane | undefined): void {
  if (!entry) return
  entry.deferred = true
  entry.charge.defer()
}

/** The unposted guest half of a spawn or exec attachment. The port and pipe views
 * leave together, either in one bootstrap or on cancellation. */
export class StagedGuestLanes {
  private readonly lanes = new Map<
    number,
    {
      readonly port: MessagePort
      initialPipeMaps?: VfsConnection["initialPipeMaps"]
      eventNotifySlot?: number | undefined
    }
  >()

  get empty(): boolean {
    return this.lanes.size === 0
  }

  stage(laneId: number, port: MessagePort): void {
    this.lanes.set(laneId, { port })
  }

  mapped(laneId: number, maps: VfsConnection["initialPipeMaps"]): void {
    const staged = this.lanes.get(laneId)
    if (staged) staged.initialPipeMaps = maps
  }

  setEventNotifySlot(laneId: number, slot: number | undefined): void {
    const staged = this.lanes.get(laneId)
    if (staged && slot !== undefined) staged.eventNotifySlot = slot
  }

  async populate(host: VfsWorkerHostClient, identity: VfsIdentity) {
    try {
      const { snapshot, initialPipeMaps } = await host.populateExec(
        identity.contextKey,
        identity.laneId,
      )
      this.mapped(identity.laneId, initialPipeMaps)
      return snapshot
    } catch (error) {
      throw isVfsErrnoError(error) ? new FilesystemError(fsErrno(error), error.message) : error
    }
  }

  take(identity: VfsIdentity): VfsConnection | undefined {
    const staged = this.lanes.get(identity.laneId)
    if (!staged) return
    this.lanes.delete(identity.laneId)
    return { ...identity, ...staged, attachGeneration: laneTargetGeneration(identity.sab) }
  }

  drop(laneId: number): boolean {
    this.lanes.get(laneId)?.port.close()
    return this.lanes.delete(laneId)
  }

  close(): void {
    for (const { port } of this.lanes.values()) port.close()
    this.lanes.clear()
  }
}

/**
 * Page-owned event & epoll bridge coordinator for `SharedFilesystem` (`signalfd` masks,
 * `ProcessOwner` signal/TTY epoll wake hints, and the lazy 96 KiB `SocketEpollSlab`).
 */
export class SharedFsEventCoordinator {
  readonly socketEpoll: SocketEpollPageBridge

  constructor(
    private readonly host: VfsWorkerHostClient,
    private readonly readyPromise: () => Promise<void>,
    private readonly onKernelStopped: (listener: () => void) => () => boolean,
    private readonly reservations: RuntimeReservations | undefined,
    exposeOnDelivery: boolean,
  ) {
    this.socketEpoll = new SocketEpollPageBridge({
      reservations,
      exposeOnDelivery,
      deliverWakes: (entries) => host.notifySocketEpollWake(entries),
    })
    host.setSocketEpollHandler({
      watch: (endpointId, slotIndex, needsSlab) =>
        this.socketEpoll.watchSocketEpoll(endpointId, slotIndex, needsSlab),
      unwatch: (endpointId, slotIndex) =>
        this.socketEpoll.unwatchSocketEpoll(endpointId, slotIndex),
    })
  }

  setSignalfdMaskHandler(handler: SignalfdMaskHandler | undefined): void {
    this.host.setSignalfdMaskHandler(handler)
  }

  notifyEpollSignal(root: number, pid: number, signal: number, active: boolean): Promise<void> {
    if (!active) return Promise.resolve()
    return this.host.notifyEpollSignal(root, pid, signal).catch(() => {})
  }

  notifyEpollTty(root: number, slot: number, active: boolean): void {
    if (!active) return
    void this.host.notifyEpollTty(root, slot).catch(() => {})
  }

  socketKernelBridge() {
    return createSocketKernelBridge(
      this.readyPromise(),
      this.host,
      this.onKernelStopped,
      this.reservations,
      (router) => this.socketEpoll.setRouter(router),
    )
  }
}

/** Bounded spare capacity per filesystem slab pool (8 x 69,632 B + 8 x 81,920 B <= 1.15 MiB). */
export const SPARE_LANES = 8

export interface SharedFsSuccessorHost {
  readonly reservations: RuntimeReservations | undefined
  readonly hasLaneAllocator: boolean
  readonly spareLanes: SharedArrayBuffer[]
  readonly spareSlotTables: SharedArrayBuffer[]
  readonly poolClock?: SlabPoolClock | undefined
  readonly lanes: Map<number, VfsIdentity>
  readonly staged: StagedGuestLanes
  readonly charges: ContextLaneCharges
  readonly parks: SharedFsParkRegistry
  host(): VfsWorkerHostClient
  isDisposed(): boolean
  isKernelStopped(): boolean
  isOwnershipLost(): boolean
  rootOf(contextKey: ContextKey): number | undefined
  chargeLane(identity: VfsIdentity): VfsIdentity
  exposeProcess(contextKey: ContextKey): void
  postingPark(
    contextKey: ContextKey,
    laneId: number,
    park: SuccessorParkHold | undefined,
  ): SharedArrayBuffer | undefined
  postingLane(identity: VfsIdentity): void
  exitSpawned(contextKey: ContextKey, retiresChildContextKey?: ContextKey): Promise<void>
  releaseLanes(identity: Pick<VfsIdentity, "contextKey">): void
  releaseChargeOnKernel(charged: ChargedLanes | undefined, refund: () => void): void
  track<T>(pending: Promise<T>): Promise<T>
}

/**
 * Owns spare-lane recycling and transactional `exec`/`spawn` successor lane staging for
 * `SharedFilesystem`.
 */
export class SharedFsSuccessorLanes {
  private readonly lanePool: IdleSlabPool<SharedArrayBuffer>
  private readonly slotTablePool: IdleSlabPool<SharedArrayBuffer>

  constructor(private readonly fs: SharedFsSuccessorHost) {
    this.lanePool = new IdleSlabPool({
      capacity: SPARE_LANES,
      items: fs.spareLanes,
      clock: fs.poolClock,
    })
    this.slotTablePool = new IdleSlabPool({
      capacity: SPARE_LANES,
      items: fs.spareSlotTables,
      clock: fs.poolClock,
    })
  }

  clearSpares(): void {
    this.lanePool.flush()
    this.slotTablePool.flush()
  }

  disposeSpares(): void {
    this.lanePool.dispose()
    this.slotTablePool.dispose()
  }

  takeSpareLane(): SharedArrayBuffer | undefined {
    return this.lanePool.take()
  }

  recycleLane(entry: ChargedLane): void {
    const sab = entry.ref?.deref()
    if (!sab || !this.canPool()) {
      entry.charge.release()
      return
    }
    this.lanePool.offer(sab, [entry.charge], zeroBuffer)
  }

  recycleSlotTable(entry: ChargedLane): void {
    const sab = entry.ref?.deref()
    if (!sab || !this.canPool()) {
      entry.charge.release()
      return
    }
    this.slotTablePool.offer(sab, [entry.charge], zeroBuffer)
  }

  private canPool(): boolean {
    return (
      this.fs.hasLaneAllocator &&
      !this.fs.isDisposed() &&
      !this.fs.isKernelStopped() &&
      !this.fs.charges.handedOut
    )
  }

  /** Every new identity backing comes from this runtime's ledger; a standalone facade has none. */
  mintBackings(): VfsIdentityBackings | undefined {
    const reservations = this.fs.reservations
    if (!reservations) return undefined
    return ledgerBackings(reservations, this.lanePool, this.slotTablePool)
  }

  /** Charge the lane, reserve the context and attach before any irreversible exec work. */
  async reserveSuccessor(
    source: VfsIdentity,
    selection: ExecSelection,
    cwd?: string,
    park?: SuccessorParkHold,
    image?: ImageRecord,
  ): Promise<ReservedSuccessorLane> {
    if (this.fs.isDisposed() || isVfsIdentityRevoked(source)) {
      park?.release()
      throw new FilesystemError(11, "Filesystem is revoked or disposed")
    }
    const backings = this.mintBackings()
    let identity: VfsIdentity
    try {
      identity = this.fs.chargeLane(createProcessVfsIdentity(source, backings))
    } catch (error) {
      park?.release()
      throw error
    }
    // Exec admits a new transport, but under the same pid and over the same process directory,
    // which an embedder that held the source can still reach: exposure carries over.
    if (this.fs.charges.exposed(source.contextKey)) this.fs.exposeProcess(identity.contextKey)
    const channel = new MessageChannelConstructor()
    this.fs.lanes.set(identity.laneId, identity)
    this.fs.staged.stage(identity.laneId, channel.port2)
    let attaching = false
    const rollback = async () => {
      revokeVfsIdentity(identity)
      const unclaimed = this.fs.staged.drop(identity.laneId)
      if (!attaching) {
        channel.port1.close()
        park?.release()
      }
      if (attaching) await this.fs.exitSpawned(identity.contextKey)
      this.fs.lanes.delete(identity.laneId)
      if (unclaimed) this.spareLane(identity)
    }
    const host = this.fs.host()
    try {
      const kernelFds = await host.reserveExec(
        source.contextKey,
        identity.contextKey,
        selection,
        image,
      )
      attaching = true
      const attachGeneration = beginLaneAttach(identity.sab)
      const parkSab = this.fs.postingPark(identity.contextKey, identity.laneId, park)
      this.fs.postingLane(identity)
      const attached = await host.attachSpawnedLane(
        identity.laneId,
        identity.contextKey,
        identity.sab,
        channel.port1,
        "adopt",
        source.contextKey,
        source.caller,
        attachGeneration,
        identity.slotTable,
        undefined,
        cwd,
        parkSab,
        image,
        undefined,
        this.fs.rootOf(source.contextKey),
      )
      this.fs.staged.setEventNotifySlot(identity.laneId, attached.eventNotifySlot)
      if (this.fs.isOwnershipLost()) {
        wakeVfsLaneLost(identity, this.fs.parks.viewFor(identity.laneId))
      }
      const publish = () => this.fs.track(host.publishProcess(identity.contextKey))
      return {
        identity,
        kernelFds,
        populate: () => this.fs.staged.populate(host, identity),
        ...(attached.stagedCwd !== undefined ? { stagedCwd: attached.stagedCwd } : {}),
        publish,
        rollback,
      }
    } catch (error) {
      const refusal = isVfsErrnoError(error)
        ? new FilesystemError(fsErrno(error), error.message)
        : error
      await rollback().catch((cleanup: unknown) => {
        throw new RollbackError(refusal, cleanup)
      })
      throw refusal
    }
  }

  /** Page receipt of a spawned child: mint its identity around the owner's context and attach it. */
  async attachSpawned(
    template: VfsIdentity,
    child: SpawnedChildLane,
    park?: SuccessorParkHold,
  ): Promise<StagedSuccessorLane> {
    let identity: VfsIdentity
    try {
      if (this.fs.isDisposed() || isVfsTemplateRevoked(template)) {
        throw new FilesystemError(11, "Filesystem is revoked or disposed")
      }
      const backings = this.mintBackings()
      identity = this.fs.chargeLane(
        createSpawnedVfsIdentity(template, child.contextKey, child.parentCaller, backings),
      )
    } catch (error) {
      park?.release()
      await this.fs
        .exitSpawned(child.contextKey, child.retiresChildContextKey)
        .catch((cleanup: unknown) => {
          throw new RollbackError(error, cleanup)
        })
      throw error
    }
    const channel = new MessageChannelConstructor()
    this.fs.lanes.set(identity.laneId, identity)
    this.fs.staged.stage(identity.laneId, channel.port2)
    let attaching = false
    const rollback = async (spare = true) => {
      revokeVfsIdentity(identity)
      const unclaimed = this.fs.staged.drop(identity.laneId)
      if (!attaching) {
        channel.port1.close()
        park?.release()
      }
      await this.fs.exitSpawned(identity.contextKey, child.retiresChildContextKey)
      this.fs.lanes.delete(identity.laneId)
      if (unclaimed && spare) this.spareLane(identity)
    }
    const host = this.fs.host()
    try {
      attaching = true
      const attachGeneration = beginLaneAttach(identity.sab)
      const parkSab = this.fs.postingPark(identity.contextKey, identity.laneId, park)
      this.fs.postingLane(identity)
      const attached = await host.attachSpawnedLane(
        identity.laneId,
        identity.contextKey,
        identity.sab,
        channel.port1,
        child.cloned ? "adopt" : "create",
        child.parentContextKey,
        child.parentCaller,
        attachGeneration,
        identity.slotTable,
        child.retiresChildContextKey,
        child.cwd,
        parkSab,
        child.image,
        child.task,
        child.rootPid,
      )
      this.fs.staged.mapped(identity.laneId, attached.initialPipeMaps)
      this.fs.staged.setEventNotifySlot(identity.laneId, attached.eventNotifySlot)
      if (this.fs.isOwnershipLost()) {
        wakeVfsLaneLost(identity, this.fs.parks.viewFor(identity.laneId))
      }
      const publish = () =>
        void this.fs.track(host.publishProcess(identity.contextKey)).catch(() => {})
      return { identity, publish, rollback }
    } catch (error) {
      const refusal = isVfsErrnoError(error)
        ? new FilesystemError(fsErrno(error), error.message)
        : error
      await rollback().catch((cleanup: unknown) => {
        throw new RollbackError(refusal, cleanup)
      })
      throw refusal
    }
  }

  private recycleOrRelease(
    pool: IdleSlabPool<SharedArrayBuffer>,
    sab: SharedArrayBuffer,
    entry: ChargedLane | undefined,
    posted: boolean,
    charged: ChargedLanes | undefined,
    refund: () => void,
  ): void {
    const offer = () => {
      if (!entry || !this.canPool()) {
        refund()
        return
      }
      entry.charge.undefer()
      pool.offer(sab, [entry.charge], zeroBuffer)
    }
    if (!posted) {
      offer()
      return
    }
    this.fs.releaseChargeOnKernel(charged, offer)
  }

  private spareLane(identity: VfsIdentity): void {
    if (!this.fs.hasLaneAllocator || this.fs.isDisposed()) return
    if (
      this.fs.charges.get(identity.contextKey)?.ownerMappings ||
      !this.fs.charges.canRefund(identity.contextKey)
    ) {
      this.fs.releaseLanes(identity)
      return
    }
    if (this.lanePool.full && this.slotTablePool.full) {
      this.fs.releaseLanes(identity)
      return
    }
    for (const cell of ownCells(identity)) this.fs.reservations?.release("filesystem-cell", cell)
    const charged = this.fs.charges.takeCharges(identity.contextKey)
    const laneEntry = charged?.lanes.get(identity.laneId)
    const lanePosted = Boolean(laneEntry?.pinned)
    const slotTablePosted = Boolean(charged?.slotTable?.pinned)
    this.recycleOrRelease(this.lanePool, identity.sab, laneEntry, lanePosted, charged, () => {
      for (const lane of charged?.lanes.values() ?? []) lane.charge.release()
    })
    this.recycleOrRelease(
      this.slotTablePool,
      identity.slotTable,
      charged?.slotTable,
      slotTablePosted,
      charged,
      () => {
        charged?.slotTable?.charge.release()
      },
    )
  }
}
