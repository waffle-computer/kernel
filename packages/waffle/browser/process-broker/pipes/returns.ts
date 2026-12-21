import {
  ALL_PIPE_BUFFER_KINDS,
  PIPE_FLAGS_KINDS,
  PIPE_LIFETIME_KINDS,
  PIPE_RING_AND_FLAGS_KINDS,
  PIPE_RING_KINDS,
  type ProgramBufferRegistry,
} from "../../../memory/program-buffers.js"
import type { RuntimeReservations } from "../../../memory/reservations.js"
import { attachPipePublicationRegistry, type PipeSharedHandle } from "../../../proc/pipes.js"
import {
  expectPipeBuffer,
  holdPipeBuffer,
  returnPipeBuffer,
  wantsReturn,
} from "../../../proc/pipe/reuse.js"
import {
  isWorkerPipeDescriptorToken,
  type PipeRecipient,
  type PipeReturnSink,
} from "../../../proc/worker-pipes.js"

const NO_PIPES: ReadonlySet<string> = new Set()

/** How close an image's Workers are to a proven stop. */
const ImageStop = Object.freeze({
  /** Nothing stops them: their process may run for any time. */
  NONE: 0,
  BEGUN: 1,
  /** They were stopped, and no proof of it is expected. */
  UNPROVEN: 2,
} as const)
type ImageStop = (typeof ImageStop)[keyof typeof ImageStop]

/** Part A: a closed pipe the page has dropped, and what may still touch its buffer for reuse. */
interface PendingReturn {
  readonly root: number
  readonly pipe: PipeSharedHandle
  /** Images that may still move bytes on the pipe, whose Workers are not proven stopped. */
  readonly images: Map<object, LaunchedImage>
  /** The pipe's maker was told not to wait for the buffer. */
  held: boolean
  ownerHolds: boolean
  kernelHolds: boolean
}

interface LaunchedImage {
  readonly pid: number
  /** The pipes the image was started with an end of. */
  readonly inherited: ReadonlySet<string>
  stop: ImageStop
}

interface RootImages {
  /** Every launched image, until its Worker's stop is proven. */
  readonly images: Map<object, LaunchedImage>
  readonly pending: Set<PendingReturn>
}

/** Part B: transient drop state for one `pipe.id` backed by a physical `AllocationRecord`. */
interface PendingPipeDrop {
  readonly root: number | undefined
  brokerLive: boolean
  ownerHolds: boolean
  kernelHolds: boolean
}

/**
 * Part B: one physical-Worker accounting record per creator-minted `allocationId` (`OwnPipeBuffers`).
 * Stays reachable past reuse, past `threadLeft(true)`, and past `rootRetired(root)` until every
 * physical Worker hold, ProcessOwner drop, and VFS kernel pipe/cell drop settles.
 */
interface AllocationRecord {
  readonly allocationId: string
  hasGuestAllocation: boolean
  creator: object | undefined
  creatorSettled: boolean
  settled: boolean
  unproven: boolean
  /** Distinct live physical Workers mapping this allocation (at most one entry per physical Worker). */
  readonly workers: Set<object>
  /** Unsettled transient `pipe.id`s currently backed by this allocation (deleted promptly on drop). */
  readonly pendingPipes: Map<string, PendingPipeDrop>
  /** Unsettled transient `PIPE_FLAGS` `cellId`s currently backed by this allocation (deleted on drop). */
  readonly pendingCells: Set<string>
}

function laneKey(laneId: number, attachGeneration: number): string {
  return `${laneId}:${attachGeneration}`
}

/**
 * Coordinates two strictly separate pipe lifecycles without owning or counting bytes:
 *
 * - **Part A (buffer reuse):** decides when a closed pipe's buffer may serve its maker's next pipe
 *   (`returnPipeBuffer`), tracking per-root images, owner retirement, and kernel mapping.
 * - **Part B (physical-Worker accounting):** tracks one `AllocationRecord` per physical
 *   `allocationId` (`OwnPipeBuffers`), recording at most one hold per physical Worker
 *   (`ThreadWorkerRecord` or main physical Worker token) plus transient `pipe.id` / `cellId`
 *   drops, and reports proven physical unmapping (or permanent unproven debt) to `ProgramBufferRegistry`.
 */
export class PipeReturns implements PipeReturnSink {
  // --- Part A state (reuse) ---
  readonly #roots = new Map<number, RootImages>()
  readonly #pending = new Map<string, PendingReturn>()
  /** The pipes the fs kernel maps. */
  readonly #kernel = new Set<string>()

  // --- Part B state (physical-Worker accounting, independent of rootRetired) ---
  readonly #allocations = new Map<string, AllocationRecord>()
  readonly #workerAllocations = new Map<object, Set<AllocationRecord>>()
  readonly #workerRoots = new Map<object, number>()
  readonly #rootWorkers = new Map<number, Set<object>>()
  readonly #unprovenRoots = new Set<number>()
  readonly #laneToWorker = new Map<string, object>()
  readonly #workerLanes = new Map<object, Set<string>>()
  readonly #unprovenLanes = new Set<string>()
  readonly #pipeToAllocation = new Map<string, string>()
  readonly #cellToAllocation = new Map<string, string>()
  #ownerProvenStopped = false

  constructor(private readonly programBuffers?: ProgramBufferRegistry) {}

  /** Distinct unsettled physical allocations currently tracked by Part B. */
  get allocationRecordCount(): number {
    return this.#allocations.size
  }

  /** Distinct live physical Workers currently holding at least one Part B allocation. */
  get trackedWorkerCount(): number {
    return this.#workerAllocations.size
  }

  /** Currently unsettled transient `pipe.id` routes in Part B. */
  get unsettledPipeRouteCount(): number {
    return this.#pipeToAllocation.size
  }

  /** Currently unsettled transient `PIPE_FLAGS` `cellId` routes in Part B. */
  get unsettledCellRouteCount(): number {
    return this.#cellToAllocation.size
  }

  // ==================== Part A: Reuse ====================

  /**
   * An image of process `pid` launches under root `root`: its Worker may map the root's pipes.
   * `inherited` names the pipes it is started with an end of.
   */
  imageMapped(
    root: number,
    image: object,
    pid: number,
    inherited: ReadonlySet<string> = NO_PIPES,
  ): void {
    const record = this.#roots.get(root) ?? { images: new Map(), pending: new Set() }
    this.#roots.set(root, record)
    const launched = { pid, inherited, stop: ImageStop.NONE }
    record.images.set(image, launched)
    for (const entry of record.pending) {
      if (!mayTouch(entry.pipe, launched)) continue
      entry.images.set(image, launched)
      this.#updateHold(entry)
    }
  }

  /** A process of the root has ended: its Workers are about to be stopped, so a hold may end. */
  processEnded(root: number): void {
    for (const entry of this.#roots.get(root)?.pending ?? [])
      if (entry.held) this.#updateHold(entry)
  }

  /** The image's Workers are being stopped. */
  imageStopping(root: number, image: object): void {
    this.#setStop(root, image, ImageStop.BEGUN)
  }

  /** The image was stopped, and nothing will prove it. */
  imageUnproven(root: number, image: object): void {
    this.#setStop(root, image, ImageStop.UNPROVEN)
  }

  /** Every Worker of the image is proven stopped. */
  imageStopped(root: number, image: object): void {
    const record = this.#roots.get(root)
    if (!record?.images.delete(image)) return
    for (const entry of record.pending) if (entry.images.delete(image)) this.#settle(entry)
    if (!record.images.size) this.rootRetired(root)
  }

  /**
   * No program of the root is left to use a buffer again (Part A only).
   * Part B physical allocation records and unsettled transient `pipe.id` / `cellId` routes
   * stay reachable until every physical Worker hold, owner drop, and kernel drop settles.
   */
  rootRetired(root: number): void {
    const record = this.#roots.get(root)
    if (!record) return
    this.#roots.delete(root)
    for (const entry of record.pending) this.#pending.delete(entry.pipe.id)
  }

  retired(root: number, pipe: PipeSharedHandle): void {
    const record = this.#roots.get(root)
    if (record && wantsReturn(pipe)) {
      const images = new Map<object, LaunchedImage>()
      for (const [image, launched] of record.images)
        if (mayTouch(pipe, launched)) images.set(image, launched)
      const kernelHolds = this.#kernel.has(pipe.id)
      const entry = { root, pipe, images, held: false, ownerHolds: true, kernelHolds }
      record.pending.add(entry)
      this.#pending.set(pipe.id, entry)
      this.#updateHold(entry)
    }
    this.#dropBrokerPipe(pipe.id, pipe.allocationId)
  }

  pending(id: string): boolean {
    return this.#pending.has(id)
  }

  /** The process owner dropped the pipe. */
  ownerRetired(id: string): void {
    const entry = this.#pending.get(id)
    if (entry) {
      entry.ownerHolds = false
      this.#settle(entry)
    }
    const allocationId = this.#pipeToAllocation.get(id)
    if (!allocationId) return
    const alloc = this.#allocations.get(allocationId)
    const pending = alloc?.pendingPipes.get(id)
    if (!alloc || !pending) return
    pending.ownerHolds = false
    this.#tryDropPendingPipe(alloc, id, pending)
  }

  kernelMapped(id: string): void {
    this.#kernel.add(id)
    const allocationId = this.#pipeToAllocation.get(id)
    if (!allocationId) return
    const pending = this.#allocations.get(allocationId)?.pendingPipes.get(id)
    if (pending) pending.kernelHolds = true
  }

  kernelUnmapped(id: string, recipients?: readonly PipeRecipient[]): void {
    this.#kernel.delete(id)
    const entry = this.#pending.get(id)
    if (entry) {
      entry.kernelHolds = false
      this.#settle(entry)
    }
    const allocationId = this.#pipeToAllocation.get(id)
    if (!allocationId) return
    const alloc = this.#allocations.get(allocationId)
    const pending = alloc?.pendingPipes.get(id)
    if (!alloc || !pending) return
    this.#attachKernelRecipients(alloc, pending.root, recipients)
    pending.kernelHolds = false
    this.#tryDropPendingPipe(alloc, id, pending)
  }

  // ==================== Part B: Physical-Worker Accounting ====================

  /** Register a live physical Worker under `root` (idempotent). */
  workerRegistered(root: number, physicalWorker: object): void {
    this.#workerRoots.set(physicalWorker, root)
    let workers = this.#rootWorkers.get(root)
    if (!workers) {
      workers = new Set()
      this.#rootWorkers.set(root, workers)
    }
    workers.add(physicalWorker)
  }

  /** Bind one VFS lane incarnation `(laneId, attachGeneration)` to its physical Worker. */
  laneMapped(root: number, laneId: number, attachGeneration: number, physicalWorker: object): void {
    this.workerRegistered(root, physicalWorker)
    const key = laneKey(laneId, attachGeneration)
    this.#laneToWorker.set(key, physicalWorker)
    let lanes = this.#workerLanes.get(physicalWorker)
    if (!lanes) {
      lanes = new Set()
      this.#workerLanes.set(physicalWorker, lanes)
    }
    lanes.add(key)
  }

  /** Record a guest-allocated physical pipe buffer (`SHARED_CONTROL_ALLOCATION` with `meta`). */
  allocationCreated(allocationId: string, physicalWorker: object, root?: number): void {
    if (root !== undefined) this.workerRegistered(root, physicalWorker)
    const alloc = this.#ensureAllocation(allocationId)
    alloc.hasGuestAllocation = true
    alloc.creator ??= physicalWorker
    this.#addWorker(alloc, physicalWorker)
  }

  /** Record physical Worker recipients of inherited or initial-mapped pipe allocations. */
  workerMappedAllocations(
    physicalWorker: object,
    allocationIds: Iterable<string>,
    root?: number,
  ): void {
    if (root !== undefined) this.workerRegistered(root, physicalWorker)
    for (const allocationId of allocationIds) {
      const alloc = this.#ensureAllocation(allocationId)
      this.#addWorker(alloc, physicalWorker)
    }
  }

  pipeAttached(root: number | undefined, handle: PipeSharedHandle, ownerForwarded: boolean): void {
    const allocationId = handle.allocationId ?? handle.id
    const alloc = this.#ensureAllocation(allocationId)
    const existing = alloc.pendingPipes.get(handle.id)
    if (existing) {
      existing.brokerLive = true
      if (ownerForwarded && !this.#ownerProvenStopped) existing.ownerHolds = true
      if (this.#kernel.has(handle.id)) existing.kernelHolds = true
      return
    }
    alloc.pendingPipes.set(handle.id, {
      root,
      brokerLive: true,
      ownerHolds: ownerForwarded && !this.#ownerProvenStopped,
      kernelHolds: this.#kernel.has(handle.id),
    })
    this.#pipeToAllocation.set(handle.id, allocationId)
  }

  brokerDisposed(id: string, handle: PipeSharedHandle): void {
    this.#dropBrokerPipe(id, handle.allocationId)
  }

  /** Record a transient `PIPE_FLAGS` cell posted into `ServedCells`. */
  cellPosted(allocationId: string, cellId: string): void {
    const alloc = this.#ensureAllocation(allocationId)
    alloc.pendingCells.add(cellId)
    this.#cellToAllocation.set(cellId, allocationId)
  }

  /** Drop a transient `PIPE_FLAGS` cell after BOTH `ServedCells` and the VFS kernel released it. */
  cellDropped(cellId: string): void {
    const allocationId = this.#cellToAllocation.get(cellId)
    if (!allocationId) return
    this.#cellToAllocation.delete(cellId)
    const alloc = this.#allocations.get(allocationId)
    if (!alloc) return
    alloc.pendingCells.delete(cellId)
    this.#trySettleAllocation(alloc)
  }

  /** ProcessOwner physically exited (`proven === true`) or lost exit proof (`proven === false`). */
  ownerStopped(proven: boolean): void {
    if (proven) this.#ownerProvenStopped = true
    for (const alloc of Array.from(this.#allocations.values())) {
      this.#settleOwnerPipes(alloc, proven)
    }
  }

  /**
   * Physical Worker exit proof (or failure) for `physicalWorker`. Called at most once when the
   * physical Worker actually exits — NOT when a reused thread ends (`threadLeft(true)`) or an
   * in-place exec Worker hands over to the next generation.
   */
  workerExited(physicalWorker: object, proven: boolean): void {
    this.#retireWorkerRoot(physicalWorker, proven)
    this.#retireWorkerLanes(physicalWorker, proven)
    const allocs = this.#workerAllocations.get(physicalWorker)
    if (!allocs) return
    this.#workerAllocations.delete(physicalWorker)
    for (const alloc of allocs) {
      this.#settleWorkerAllocation(alloc, physicalWorker, proven)
    }
  }

  // ==================== Part A helpers ====================

  #setStop(root: number, image: object, stop: ImageStop): void {
    const record = this.#roots.get(root)
    const launched = record?.images.get(image)
    if (!record || !launched) return
    launched.stop = stop
    for (const entry of record.pending) if (entry.images.has(image)) this.#updateHold(entry)
  }

  /** Tell the maker whether the return is due once the Workers being stopped have stopped. */
  #updateHold(entry: PendingReturn): void {
    const held = Array.from(entry.images.values()).some((image) => staysMapped(entry.pipe, image))
    if (held === entry.held) return
    entry.held = held
    const move = held ? holdPipeBuffer : expectPipeBuffer
    move(entry.pipe, entry.pipe.wake)
  }

  #settle(entry: PendingReturn): void {
    if (entry.ownerHolds || entry.kernelHolds || entry.images.size) return this.#updateHold(entry)
    this.#pending.delete(entry.pipe.id)
    this.#roots.get(entry.root)?.pending.delete(entry)
    returnPipeBuffer(entry.pipe, entry.pipe.wake)
  }

  // ==================== Part B helpers ====================

  #ensureAllocation(allocationId: string): AllocationRecord {
    const existing = this.#allocations.get(allocationId)
    if (existing) return existing
    const created: AllocationRecord = {
      allocationId,
      hasGuestAllocation: false,
      creator: undefined,
      creatorSettled: false,
      settled: false,
      unproven: false,
      workers: new Set(),
      pendingPipes: new Map(),
      pendingCells: new Set(),
    }
    this.#allocations.set(allocationId, created)
    return created
  }

  #addWorker(alloc: AllocationRecord, physicalWorker: object): void {
    if (alloc.workers.has(physicalWorker)) return
    alloc.workers.add(physicalWorker)
    let allocs = this.#workerAllocations.get(physicalWorker)
    if (!allocs) {
      allocs = new Set()
      this.#workerAllocations.set(physicalWorker, allocs)
    }
    allocs.add(alloc)
  }

  #dropBrokerPipe(pipeId: string, fallbackAllocationId: string | undefined): void {
    const allocationId = this.#pipeToAllocation.get(pipeId) ?? fallbackAllocationId ?? pipeId
    const alloc = this.#allocations.get(allocationId)
    const pending = alloc?.pendingPipes.get(pipeId)
    if (!alloc || !pending) return
    pending.brokerLive = false
    this.#tryDropPendingPipe(alloc, pipeId, pending)
  }

  #attachKernelRecipients(
    alloc: AllocationRecord,
    root: number | undefined,
    recipients: readonly PipeRecipient[] | undefined,
  ): void {
    if (recipients === undefined) {
      if (root === undefined) return
      if (this.#unprovenRoots.has(root)) this.#markUnproven(alloc)
      for (const worker of this.#rootWorkers.get(root) ?? []) this.#addWorker(alloc, worker)
      return
    }
    for (const recipient of recipients) {
      const key = laneKey(recipient.laneId, recipient.attachGeneration)
      const worker = this.#laneToWorker.get(key)
      if (worker) this.#addWorker(alloc, worker)
      else if (this.#unprovenLanes.has(key)) this.#markUnproven(alloc)
    }
  }

  #settleOwnerPipes(alloc: AllocationRecord, proven: boolean): void {
    for (const [pipeId, pending] of Array.from(alloc.pendingPipes)) {
      if (!pending.ownerHolds) continue
      if (!proven) {
        this.#markUnproven(alloc)
        return
      }
      pending.ownerHolds = false
      this.#tryDropPendingPipe(alloc, pipeId, pending)
    }
  }

  #tryDropPendingPipe(alloc: AllocationRecord, pipeId: string, pending: PendingPipeDrop): void {
    if (pending.brokerLive || pending.ownerHolds || pending.kernelHolds) return
    alloc.pendingPipes.delete(pipeId)
    this.#pipeToAllocation.delete(pipeId)
    this.#trySettleAllocation(alloc)
  }

  #markUnproven(alloc: AllocationRecord): void {
    if (alloc.unproven) return
    alloc.unproven = true
    if (!alloc.hasGuestAllocation) return
    this.programBuffers?.unproven(
      alloc.allocationId,
      alloc.creatorSettled ? PIPE_RING_AND_FLAGS_KINDS : ALL_PIPE_BUFFER_KINDS,
    )
  }

  #retireWorkerRoot(physicalWorker: object, proven: boolean): void {
    const root = this.#workerRoots.get(physicalWorker)
    this.#workerRoots.delete(physicalWorker)
    if (root === undefined) return
    const workers = this.#rootWorkers.get(root)
    workers?.delete(physicalWorker)
    if (workers?.size === 0) this.#rootWorkers.delete(root)
    if (!proven) this.#unprovenRoots.add(root)
  }

  #retireWorkerLanes(physicalWorker: object, proven: boolean): void {
    const lanes = this.#workerLanes.get(physicalWorker)
    if (!lanes) return
    this.#workerLanes.delete(physicalWorker)
    for (const key of lanes) {
      if (this.#laneToWorker.get(key) === physicalWorker) this.#laneToWorker.delete(key)
      if (!proven) this.#unprovenLanes.add(key)
    }
  }

  #settleWorkerAllocation(alloc: AllocationRecord, physicalWorker: object, proven: boolean): void {
    alloc.workers.delete(physicalWorker)
    if (!proven) {
      this.#markUnproven(alloc)
      this.#trySettleAllocation(alloc)
      return
    }
    if (alloc.creator === physicalWorker && !alloc.creatorSettled) {
      alloc.creatorSettled = true
      if (alloc.hasGuestAllocation && !alloc.unproven) {
        this.programBuffers?.finished(alloc.allocationId, PIPE_LIFETIME_KINDS)
      }
    }
    this.#trySettleAllocation(alloc)
  }

  #trySettleAllocation(alloc: AllocationRecord): void {
    if (alloc.settled) return
    if (alloc.workers.size > 0 || alloc.pendingPipes.size > 0 || alloc.pendingCells.size > 0) return
    alloc.settled = true
    this.#allocations.delete(alloc.allocationId)
    if (!alloc.hasGuestAllocation) return
    if (alloc.unproven) {
      this.programBuffers?.unproven(alloc.allocationId, ALL_PIPE_BUFFER_KINDS)
      return
    }
    if (!alloc.creatorSettled) {
      alloc.creatorSettled = true
      this.programBuffers?.finished(alloc.allocationId, PIPE_LIFETIME_KINDS)
    }
    this.programBuffers?.finished(alloc.allocationId, PIPE_RING_AND_FLAGS_KINDS)
  }
}

/** The pipes among the descriptors an image is started with (Part A). */
export function inheritedPipes(tokens: readonly unknown[]): ReadonlySet<string> {
  return new Set(tokens.filter(isWorkerPipeDescriptorToken).map(({ endpoint }) => endpoint.id))
}

/** Distinct physical allocation ids carried by startup pipe descriptors and initial kernel pipe maps (Part B). */
export function inheritedAllocationIds(
  tokens: readonly unknown[],
  initialMaps?: readonly { readonly handle: Pick<PipeSharedHandle, "id" | "allocationId"> }[],
): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const token of tokens) {
    if (!isWorkerPipeDescriptorToken(token)) continue
    ids.add(token.endpoint.allocationId ?? token.endpoint.id)
  }
  if (initialMaps) {
    for (const map of initialMaps) ids.add(map.handle.allocationId ?? map.handle.id)
  }
  return ids
}

/** Expose all pipe SABs and guest pipe allocations carried in a handed-out transport's `resources`. */
export function exposeTransportPipes(
  reservations: Pick<RuntimeReservations, "expose" | "ownsBuffer" | "programBuffers">,
  resources: readonly unknown[],
): void {
  for (const token of resources) {
    if (!isWorkerPipeDescriptorToken(token)) continue
    const { endpoint } = token
    const allocationId = endpoint.allocationId ?? endpoint.id
    reservations.expose(endpoint.buffer)
    reservations.expose(endpoint.fdflags)
    reservations.expose(endpoint.lifetime)
    if (endpoint.wake.buffer instanceof SharedArrayBuffer) {
      reservations.expose(endpoint.wake.buffer)
    }
    reservations.expose(endpoint.registry.buffer)
    if (endpoint.registry.wake.buffer instanceof SharedArrayBuffer) {
      reservations.expose(endpoint.registry.wake.buffer)
    }
    if (!reservations.ownsBuffer("control", endpoint.buffer)) {
      reservations.programBuffers.expose(allocationId, PIPE_RING_KINDS)
    }
    if (!reservations.ownsBuffer("control", endpoint.fdflags)) {
      reservations.programBuffers.expose(allocationId, PIPE_FLAGS_KINDS)
    }
  }
}

function mayTouch(pipe: PipeSharedHandle, { pid, inherited }: LaunchedImage): boolean {
  return inherited.has(pipe.id) || ended(pipe, pid)
}

/** Whether the image may map the pipe for any time. One whose process ended is about to be stopped. */
function staysMapped(pipe: PipeSharedHandle, { pid, stop }: LaunchedImage): boolean {
  if (stop === ImageStop.NONE) return !ended(pipe, pid)
  return stop === ImageStop.UNPROVEN
}

/** Whether process `pid` of the pipe's root has ended. Its registry row goes when it is reaped. */
function ended(pipe: PipeSharedHandle, pid: number): boolean {
  const registry = attachPipePublicationRegistry(pipe.registry)
  // Without PID enrollment every image may still hold a copy, even without a startup token.
  return registry.local || registry.isRevoked(pid)
}
