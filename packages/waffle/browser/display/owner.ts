import { isObservablePlaceholder, observeClear } from "./visible-clear.js"
import { readElementMetrics, SurfaceObservers } from "./surface-observers.js"
import { OutputResult, type ShmOutput } from "./shm-output.js"
export type {
  ShmBatch,
  ShmChange,
  ShmImage,
  ShmOutput,
  ShmPlacement,
  ShmTarget,
} from "./shm-output.js"
import { GpuBindings, type DisplayGpuClient, type DisplayGpuBinding } from "./gpu-bindings.js"
import {
  createGraphicsSession,
  createLaunchPorts,
  type LaunchPorts,
  type PrimaryImage,
} from "./graphics-session.js"
import type { GraphicsSession } from "./eligibility.js"
export type { GraphicsSession } from "./eligibility.js"
export type { DisplayGpuClient, DisplayGpuBinding } from "./gpu-bindings.js"
import { graphicsLaunchRetention } from "./launch-retention.js"
import {
  createServiceReaders,
  type ServiceReaderFence,
  type JoinedServiceReaders,
} from "./service-readers.js"
import {
  ServiceMessageType,
  type DisplayServiceRequest,
  type DisplayServiceReply,
  type ServiceShmUpdate,
  type ServiceSurface,
} from "./service-protocol.js"
import { settleGraphicsOpen, validGraphicsOpen } from "./open.js"
import { GrantPortHub, grantPortHub, registerGrantPortHub } from "./threaded-grant.js"
import { RevisionLatchController, type DisplayRevisionCommit } from "./revision-latch.js"
import { allocateSharedControl } from "../../memory/control.js"
import {
  DISPLAY_IMAGE_SURFACE_LIMIT,
  DISPLAY_SURFACE_LIMIT,
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
  GPU_CONNECTION_LIMIT,
  GPU_ERRNO,
  GPU_TERMINAL,
  GrantRevocation,
  OpenControl,
  OpenStatus,
  GraphicsMessage,
  SURFACE_INFO_VERSION_STEP,
  SurfaceInfoCell,
  type DisplayShmFrame,
  type GraphicsGrant,
  type GraphicsOpen,
} from "./protocol.js"
import {
  createModuleWorker,
  RuntimeService,
  serviceWorkerSource,
  type WorkerSource,
} from "../worker/source.js"

export type { DisplayRevisionCommit } from "./revision-latch.js"
export {
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
  type DisplayPackedRect,
  type DisplayRect,
  type DisplayShmFrame,
} from "./protocol.js"

export interface DisplaySurfaceOptions {
  /** Optional image owner identifier for per-image software surface ceilings (32/image). */
  readonly imageId?: number
}

export interface DisplayGroupSurfaceUpdate {
  readonly surface: DisplaySurface
  readonly frame: DisplayShmFrame
}

export interface DisplaySinkRebindResult {
  /** True when an existing retained image was republished onto the new sink. */
  readonly republished: boolean
  /** True when a retained image existed before the rebind but could not be carried over. */
  readonly retainedLost: boolean
}

export interface DisplaySurface {
  readonly id: number
  /** Present a software SHM frame directly onto this surface (transfers `frame.pixels`). */
  presentShm(frame: DisplayShmFrame): Promise<void>
  /** Replace this surface's visible `<canvas>` sink and republish any retained image. */
  rebindSink(canvas: HTMLCanvasElement): Promise<DisplaySinkRebindResult>
  /** Clear retained visible pixels and reclaim retained software texture backing. */
  unmap(): void
  dispose(): void
}

export interface DisplayGraphicsGrant extends GraphicsGrant {
  /** Add a commit-aligned window to an open connection on this grant. */
  bind(
    connection: number,
    surface: DisplaySurface,
    resizeGeneration: number,
  ): Promise<DisplayGpuBinding>
}

export interface RuntimeDisplay {
  readonly formats: typeof DisplayPixelFormat
  readonly errorCodes: typeof DisplayShmErrorCode
  createShmOutput(imageId: number, width: number, height: number): Promise<ShmOutput>
  createSurface(canvas: HTMLCanvasElement, options?: DisplaySurfaceOptions): DisplaySurface
  /**
   * Stage a synchronized revision of software updates for `group`. The display worker prepares
   * bitmaps and signals ready; on the next `requestAnimationFrame` the page latches one ready
   * revision per group, the worker resizes visible backing and installs bitmaps, and the promise
   * resolves after the worker acknowledges installation.
   */
  stageRevision(
    group: number,
    revision: number,
    updates: readonly DisplayGroupSurfaceUpdate[],
  ): Promise<DisplayRevisionCommit>
  createGraphicsSession(onOpen: (client: DisplayGpuClient) => void): GraphicsSession
  grant(options: {
    readonly surfaces: readonly DisplaySurface[]
    readonly gpu: boolean
  }): DisplayGraphicsGrant
}

type GrantId = number & { readonly __brand: "GraphicsGrantId" }
type ServiceIncarnation = number & { readonly __brand: "DisplayServiceIncarnation" }

const SurfaceState = Object.freeze({
  local: "local",
  transferring: "transferring",
  transferred: "transferred",
  lost: "lost",
  disposed: "disposed",
} as const)
type SurfaceState = (typeof SurfaceState)[keyof typeof SurfaceState]

interface SurfaceOwner {
  readonly surface: DisplaySurface
  element: HTMLCanvasElement
  pendingSinks: HTMLCanvasElement[] | undefined
  readonly info: SharedArrayBuffer
  readonly imageId: number | undefined
  holder: GrantId | undefined
  state: SurfaceState
}

/** Every open connection, plus one closed predecessor each that the service has yet to report. */
const GRANT_OPEN_RECORD_LIMIT = 2 * GPU_CONNECTION_LIMIT

interface GrantOwner {
  primary?: PrimaryImage
  binding: ServiceOwner | undefined
  readonly id: GrantId
  readonly hub: GrantPortHub
  readonly revocation: Int32Array
  readonly surfaces: SurfaceOwner[]
  readonly opens: Map<number, GraphicsOpen>
  /** IDs in `opens` the guest has closed and the service has not reported closed yet. */
  readonly closing: Set<number>
  /** One controller per primary client the page saw, aborted when that connection ends. */
  readonly clients: Map<number, AbortController>
  state: "live" | "revoking" | "retired"
  readonly retire: () => void
  readonly retired: Promise<void>
}

interface ServiceRetirement {
  readonly readers: Promise<JoinedServiceReaders>
  readonly settled: Promise<void>
}

interface ServiceCleanup {
  cancel?: () => void
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

function collectSurfacePlaceholders(
  placeholders: Set<HTMLCanvasElement>,
  surface: SurfaceOwner,
): void {
  if (surface.state !== SurfaceState.transferred) return
  if (isObservablePlaceholder(surface.element)) placeholders.add(surface.element)
  if (!surface.pendingSinks) return
  for (const pending of surface.pendingSinks) {
    if (isObservablePlaceholder(pending)) placeholders.add(pending)
  }
}

function collectPlaceholders(
  owner: ServiceOwner,
  surfaces: Iterable<SurfaceOwner>,
): HTMLCanvasElement[] {
  const placeholders = new Set<HTMLCanvasElement>()
  for (const surface of surfaces) collectSurfacePlaceholders(placeholders, surface)
  for (const ref of owner.disposedCanvases) {
    const element = ref.deref()
    if (element && isObservablePlaceholder(element)) placeholders.add(element)
  }
  return Array.from(placeholders)
}

function compactDisposedCanvases(owner: ServiceOwner): void {
  let write = 0
  for (const ref of owner.disposedCanvases) {
    const element = ref.deref()
    if (!element || !isObservablePlaceholder(element)) continue
    owner.disposedCanvases[write++] = ref
  }
  owner.disposedCanvases.length = write
}

function trackDisposedCanvas(owner: ServiceOwner, element: HTMLCanvasElement): void {
  compactDisposedCanvases(owner)
  owner.disposedCanvases.push(new WeakRef(element))
}

function trackSurfaceDisposedCanvases(
  owner: ServiceOwner,
  element: HTMLCanvasElement,
  pendingSinks: readonly HTMLCanvasElement[] | undefined,
): void {
  trackDisposedCanvas(owner, element)
  if (!pendingSinks) return
  for (const pending of pendingSinks) owner.disposedCanvases.push(new WeakRef(pending))
}

function isCanvasOwned(surfaces: Iterable<SurfaceOwner>, element: HTMLCanvasElement): boolean {
  for (const owned of surfaces) {
    if (owned.element === element || owned.pendingSinks?.includes(element)) return true
  }
  return false
}

function removePendingSink(surface: SurfaceOwner, canvas: HTMLCanvasElement): void {
  const sinks = surface.pendingSinks
  if (!sinks) return
  const index = sinks.indexOf(canvas)
  if (index !== -1) sinks.splice(index, 1)
  if (sinks.length === 0) surface.pendingSinks = undefined
}

function assertCanvasElement(canvas: unknown): asserts canvas is HTMLCanvasElement {
  if (canvas === null || typeof canvas !== "object") {
    throw new TypeError("Display sink must be a canvas element")
  }
  const candidate = canvas as Partial<HTMLCanvasElement>
  if (
    typeof candidate.tagName !== "string" ||
    candidate.tagName.toUpperCase() !== "CANVAS" ||
    typeof candidate.transferControlToOffscreen !== "function"
  ) {
    throw new TypeError("Display sink must be a canvas element")
  }
}

function assertLiveCanvasWindow(canvas: HTMLCanvasElement): void {
  const doc: Document | null | undefined = canvas.ownerDocument
  if (doc === null || (doc === undefined && typeof globalThis.document !== "undefined")) {
    throw new Error("Canvas document is detached")
  }
  if (!doc) return
  const view = doc.defaultView
  if (doc !== globalThis.document) {
    if (!view || view.closed) throw new Error("Canvas window is closed")
    return
  }
  if (view === null || view?.closed) throw new Error("Canvas window is closed")
}

function finishCleanup(
  owner: ServiceOwner,
  data: Extract<DisplayServiceReply, { type: typeof ServiceMessageType.disposed }>,
  surfaces: Iterable<SurfaceOwner>,
) {
  const cleanup = owner.cleanup
  if (!cleanup || cleanup.cancel) return
  const finish = () => {
    owner.cleanup = undefined
    if (data.failed) cleanup.reject(new Error("Display service cleanup retained"))
    else cleanup.resolve()
  }
  if (data.failed || !data.clearDeadline) return finish()
  const lifetime = new AbortController()
  cleanup.cancel = () => lifetime.abort()
  observeClear(collectPlaceholders(owner, surfaces), data.clearDeadline, lifetime.signal, finish)
}

interface PendingPresent {
  readonly surfaceId: number
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

interface PendingRebind {
  readonly surface: SurfaceOwner
  readonly canvas: HTMLCanvasElement
  readonly resolve: (result: DisplaySinkRebindResult) => void
  readonly reject: (error: Error) => void
}

interface ServiceOwner {
  worker: Worker | undefined
  readonly constructed: Promise<Worker | undefined>
  readonly incarnation: ServiceIncarnation
  readonly readers: ServiceReaderFence
  readonly exposed: Map<GrantOwner, Set<GraphicsOpen>>
  readonly disposedCanvases: WeakRef<HTMLCanvasElement>[]
  cleanup: ServiceCleanup | undefined
  retirement: ServiceRetirement | undefined
  readonly retirementStarted: Promise<ServiceRetirement>
  readonly beginRetirement: (retirement: ServiceRetirement) => void
  phase: "starting" | "live" | "closing" | "joined" | "retained"
}

// Reader join is not alias-release evidence. Keep original wrappers through page destruction.
const retainedServices = new Set<ServiceOwner>()
const retainedGrants = new Set<GrantOwner>()
const ownedWorkers = new WeakSet<Worker>()

export interface DisplayOwnerOptions {
  readonly worker?: WorkerSource
  readonly commandBytes?: number
  readonly completionBytes?: number
}

/** Page-only owner. Constructing it, surfaces or grants never loads a GPU implementation. */
export function createDisplayOwner(checkLive: () => void, options: DisplayOwnerOptions = {}) {
  const commandBytes = ringSize(options.commandBytes ?? 4 * 1024 * 1024)
  const completionBytes = ringSize(options.completionBytes ?? 256 * 1024)
  const surfaces = new Map<number, SurfaceOwner>()
  const imageSurfaceCounts = new Map<number, number>()
  const retainedImageSurfaceCounts = new Map<number, number>()
  const grants = new Map<number, GrantOwner>()
  const pendingPresents = new Map<number, PendingPresent>()
  const pendingRebinds = new Map<number, PendingRebind>()
  const revisions = new RevisionLatchController()
  const lifetime = new AbortController()
  let nextSurface = 1,
    nextGrant = 1,
    nextPresent = 1,
    nextRebind = 1,
    incarnation = 0,
    retainedSurfaceCount = 0
  let service: ServiceOwner | undefined
  let disposed = false
  let frame: number | undefined
  let disposal: Promise<void> | undefined
  let retained = false

  const rejectPresentsForSurface = (surfaceId: number, reason: string) => {
    const error = new Error(reason)
    for (const [requestId, entry] of Array.from(pendingPresents)) {
      if (entry.surfaceId !== surfaceId) continue
      pendingPresents.delete(requestId)
      entry.reject(error)
    }
  }
  const rejectAllPresents = (reason: string) => {
    const error = new Error(reason)
    for (const entry of pendingPresents.values()) entry.reject(error)
    pendingPresents.clear()
  }
  const rejectRebindsForSurface = (surfaceId: number, reason: string) => {
    const error = new Error(reason)
    for (const [requestId, entry] of Array.from(pendingRebinds)) {
      if (entry.surface.surface.id !== surfaceId) continue
      pendingRebinds.delete(requestId)
      entry.reject(error)
    }
  }
  const rejectAllRebinds = (reason: string) => {
    const error = new Error(reason)
    for (const entry of pendingRebinds.values()) entry.reject(error)
    pendingRebinds.clear()
  }

  const assertLive = () => {
    checkLive()
    if (disposed) throw new Error("Display disposed")
  }
  const post = (message: DisplayServiceRequest, transfer: Transferable[] = []) =>
    liveService().worker.postMessage(message, transfer)
  const liveService = () => {
    if (!service || service.phase !== "live" || !boundService(service))
      throw new Error("Display service retirement pending")
    return service
  }
  const bindings = new GpuBindings(post, (surface) => {
    assertLive()
    const owned = surfaces.get(surface.id)
    if (!owned || owned.surface !== surface || owned.holder !== undefined)
      throw new Error("Surface unavailable")
    if (nextSurface > 0xffffffff) throw new RangeError("GPU binding identities exhausted")
    ensureAttachedForDisplay([owned])
    return nextSurface++
  })
  /** End the grant's bindings and abort the signal of each client on `connection`, or all. */
  const revokeClients = (grant: GrantOwner, connection?: number) => {
    bindings.revoke(grant.id, connection)
    for (const [id, client] of grant.clients) {
      if (connection !== undefined && id !== connection) continue
      grant.clients.delete(id)
      client.abort()
    }
  }
  const finish = (grant: GrantOwner) => {
    if (grant.state === "retired") return
    grant.state = "retired"
    revokeClients(grant)
    Atomics.store(grant.revocation, GrantRevocation.flag, GrantRevocation.revoked)
    Atomics.notify(grant.revocation, GrantRevocation.flag)
    for (const surface of grant.surfaces) {
      if (surface.holder === grant.id) surface.holder = undefined
    }
    grant.primary = undefined
    grant.hub.revokeAll(GPU_TERMINAL.revoked)
    grant.opens.clear()
    grant.closing.clear()
    grants.delete(grant.id)
    grant.retire()
  }
  const retireService = (owner: ServiceOwner) => {
    if (owner.retirement) return owner.retirement
    owner.phase = "closing"
    const closed = owner.readers.close()
    let begin!: () => void, fail!: (error: unknown) => void
    const logical = new Promise<void>((resolve, reject) => {
      begin = resolve
      fail = reject
    })
    const readers = logical.then(() => joinServiceReaders(owner, closed, finish))
    const settled = readers
      .then(async () => {
        const worker = await owner.constructed
        await worker?.terminate()
        if (!worker) retainedServices.delete(owner)
        if (service === owner) {
          service = undefined
          retainedSurfaceCount = 0
          retainedImageSurfaceCounts.clear()
        }
      })
      .catch((error: unknown) => {
        owner.phase = "retained"
        retained = true
        throw error
      })
    owner.retirement = { readers, settled }
    owner.beginRetirement(owner.retirement)
    void settled.catch(() => {})
    try {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      owner.cleanup?.cancel?.()
      owner.cleanup = undefined
      owner.disposedCanvases.length = 0
      revisions.failAll("Display service retired")
      rejectAllPresents("Display service retired")
      rejectAllRebinds("Display service retired")
      for (const surface of surfaces.values()) {
        surface.pendingSinks = undefined
        if (
          surface.state === SurfaceState.transferred ||
          surface.state === SurfaceState.transferring
        )
          surface.state = SurfaceState.lost
      }
      for (const [grant, opens] of owner.exposed) {
        revokeClients(grant)
        revokeExposed(grant, opens)
      }
      begin()
    } catch (error) {
      fail(error)
    }
    return owner.retirement
  }
  const failService = (owner: ServiceOwner) => {
    retireService(owner)
  }
  const bind = async (
    grant: GrantOwner,
    connection: number,
    surface: DisplaySurface,
    resizeGeneration: number,
  ) => {
    const open = grant.opens.get(connection)
    if (
      grant.state !== "live" ||
      !open ||
      (grant.primary && !grant.primary.active()) ||
      Atomics.load(new Int32Array(open.control), OpenControl.status) !== OpenStatus.open
    )
      throw new Error("GPU image is unavailable")
    return bindings.bind(grant.id, connection, surface, resizeGeneration)
  }
  const opened = (owner: ServiceOwner, grant: GrantOwner | undefined, connection: number) => {
    if (
      !grant?.primary ||
      grant.binding !== owner ||
      grant.state !== "live" ||
      !grant.opens.has(connection)
    )
      return
    const image = grant.primary
    if (!image.active()) return revoke(grant)
    const lifetime = new AbortController()
    grant.clients.set(connection, lifetime)
    try {
      image.opened(
        Object.freeze({
          pid: image.pid,
          generation: image.generation,
          signal: lifetime.signal,
          bind: (surface: DisplaySurface, resizeGeneration: number) =>
            bind(grant, connection, surface, resizeGeneration),
        }),
      )
    } catch {
      revoke(grant)
    }
  }
  const handleReply = (owner: ServiceOwner, data: DisplayServiceReply) => {
    if (data.type === ServiceMessageType.output) {
      const { receipt } = data
      if (service === owner && owner.phase === "live") revisions.outputs.receive(receipt)
      else if (receipt.result.status === OutputResult.ready) receipt.result.image.close()
      return
    }
    if (service !== owner || owner.phase !== "live") return
    switch (data.type) {
      case ServiceMessageType.gpuResult:
        bindings.reply(data.requestId, data.ok)
        return
      case ServiceMessageType.gpuOpened:
        opened(owner, grants.get(data.grant), data.id)
        return
      case ServiceMessageType.revisionReady:
        revisions.markReady(data.group, data.revision)
        return
      case ServiceMessageType.revisionFailed:
        revisions.markFailed(data.group, data.revision, data.message, data.code)
        return
      case ServiceMessageType.revisionLatched:
        revisions.markLatched(data.group, data.revision)
        return
      case ServiceMessageType.shmPresented: {
        const pending = pendingPresents.get(data.requestId)
        if (!pending) return
        pendingPresents.delete(data.requestId)
        pending.resolve()
        return
      }
      case ServiceMessageType.shmPresentFailed: {
        if (data.requestId === undefined) return
        const pending = pendingPresents.get(data.requestId)
        if (!pending) return
        pendingPresents.delete(data.requestId)
        pending.reject(new DisplayShmError(data.code, data.message))
        return
      }
      case ServiceMessageType.surfaceRetained:
        retainedSurfaceCount++
        if (data.imageId !== undefined) {
          retainedImageSurfaceCounts.set(
            data.imageId,
            (retainedImageSurfaceCounts.get(data.imageId) ?? 0) + 1,
          )
        }
        return
      case ServiceMessageType.surfaceRebound:
        handleSurfaceRebound(owner, data)
        return
      case ServiceMessageType.disposed:
        finishCleanup(owner, data, surfaces.values())
        return
      case ServiceMessageType.retirementFailed:
      case ServiceMessageType.retired:
      case ServiceMessageType.closed: {
        const grant = grants.get(data.grant)
        if (!grant || grant.binding !== owner) return
        if (data.type === ServiceMessageType.retirementFailed) failService(owner)
        else if (data.type === ServiceMessageType.retired && grant.state === "revoking")
          finish(grant)
        else if (data.type === ServiceMessageType.closed) {
          grant.opens.delete(data.id)
          grant.closing.delete(data.id)
          revokeClients(grant, data.id)
        }
        return
      }
    }
  }
  const tick = () => {
    frame = undefined
    if (!service || disposed) return
    try {
      for (const latch of revisions.collectLatches()) {
        post({ type: ServiceMessageType.latch, group: latch.group, revision: latch.revision })
      }
      post({ type: ServiceMessageType.tick })
    } catch {
      failService(service)
      return
    }
    frame = requestAnimationFrame(tick)
  }
  const activate = (): ServiceOwner => {
    if (service) return liveService()
    assertLive()
    const readers = createServiceReaders()
    let constructed!: (worker: Worker | undefined) => void
    let beginRetirement!: (retirement: ServiceRetirement) => void
    const retirementStarted = new Promise<ServiceRetirement>((resolve) => {
      beginRetirement = resolve
    })
    const owner: ServiceOwner = {
      worker: undefined,
      constructed: new Promise<Worker | undefined>((resolve) => {
        constructed = resolve
      }),
      readers,
      incarnation: serviceIncarnation(++incarnation),
      exposed: new Map(),
      disposedCanvases: [],
      cleanup: undefined,
      phase: "starting",
      retirement: undefined,
      retirementStarted,
      beginRetirement,
    }
    retainedServices.add(owner)
    service = owner
    let worker: Worker
    try {
      worker = createDisplayWorker(options)
      if (ownedWorkers.has(worker)) throw new Error("Display Worker already owned")
      ownedWorkers.add(worker)
      owner.worker = worker
      constructed(worker)
      assertLive()
      if (owner.retirement) throw new Error("Display service retired during construction")
      owner.phase = "live"
    } catch (error) {
      constructed(undefined)
      failService(owner)
      throw error
    }
    worker.onerror = () => failService(owner)
    worker.onmessageerror = () => failService(owner)
    worker.onmessage = ({ data }: MessageEvent<DisplayServiceReply>) => handleReply(owner, data)
    try {
      liveService()
      worker.postMessage({
        type: ServiceMessageType.bootstrap,
        readers: readers.bootstrap,
        incarnation: owner.incarnation,
      })
    } catch (error) {
      failService(owner)
      throw error
    }
    assertLive()
    liveService()
    frame = requestAnimationFrame(tick)
    return owner
  }
  const ensureTransferred = (surface: SurfaceOwner, transfer: Transferable[]): ServiceSurface => {
    if (surface.state === SurfaceState.lost || surface.state === SurfaceState.disposed)
      throw new Error("Surface lost")
    if (surface.state === SurfaceState.transferred) return { id: surface.surface.id }
    if (surface.state !== SurfaceState.local) throw new Error("Surface transfer pending")
    surface.state = SurfaceState.transferring
    post({
      type: ServiceMessageType.surfaceRegister,
      id: surface.surface.id,
      imageId: surface.imageId,
    })
    if (surface.state !== SurfaceState.transferring)
      throw new Error("Surface lost during registration")
    const canvas = surface.element.transferControlToOffscreen()
    if (surface.state !== SurfaceState.transferring) throw new Error("Surface lost during transfer")
    surface.state = SurfaceState.transferred
    transfer.push(canvas)
    return { id: surface.surface.id, canvas }
  }
  const ensureAttachedForDisplay = (owners: readonly SurfaceOwner[]): void => {
    const transfer: Transferable[] = []
    const newlyAttached: ServiceSurface[] = []
    for (const surface of owners) {
      if (surface.state === SurfaceState.transferred) continue
      newlyAttached.push(ensureTransferred(surface, transfer))
    }
    if (newlyAttached.length > 0) {
      post({ type: ServiceMessageType.surfaceAttach, surfaces: newlyAttached }, transfer)
    }
  }
  const attach = (grant: GrantOwner, open: GraphicsOpen) => {
    // Publish ownership before worker construction or any transfer can fail.
    grant.opens.set(open.id, open)
    try {
      assertLive()
      if (grant.state !== "live") throw new Error("Revoked grant")
      const owner = activate()
      if (grant.binding && grant.binding !== owner)
        throw new Error("GPU grant belongs to retired service")
      grant.binding = owner
      let exposure = owner.exposed.get(grant)
      if (!exposure) owner.exposed.set(grant, (exposure = new Set()))
      exposure.add(open)
      const transfer: Transferable[] = []
      const attached: ServiceSurface[] = grant.surfaces.map((surface) =>
        ensureTransferred(surface, transfer),
      )
      if (grant.state !== "live" || (grant.primary && !grant.primary.active())) {
        settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.revoked)
        revoke(grant)
        return
      }
      post(
        {
          type: ServiceMessageType.open,
          grant: grant.id,
          open,
          surfaces: attached,
          ...(grant.primary ? { primary: true } : {}),
        },
        transfer,
      )
    } catch {
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.service)
      if (service) failService(service)
      if (!grant.binding) finish(grant)
    }
  }
  const revoke = (grant: GrantOwner) => {
    if (grant.state !== "live") return
    grant.state = "revoking"
    revokeClients(grant)
    Atomics.store(grant.revocation, GrantRevocation.flag, GrantRevocation.revoked)
    Atomics.notify(grant.revocation, GrantRevocation.flag)
    grant.hub.settleShared(GPU_TERMINAL.revoked)
    for (const open of grant.opens.values())
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.revoked)
    for (const surface of grant.surfaces) {
      if (surface.holder === grant.id) surface.holder = undefined
    }
    if (!grant.binding) {
      finish(grant)
      return
    }
    try {
      if (grant.binding.phase !== "live" || !boundService(grant.binding)) return
      grant.binding.worker.postMessage({ type: ServiceMessageType.revoke, grant: grant.id })
    } catch {
      failService(grant.binding)
    }
  }
  const refresh = (surface: SurfaceOwner, forceClosed = false) => {
    if (surface.state === SurfaceState.disposed) return
    const metrics = readElementMetrics(surface.element, forceClosed)
    const cells = new Int32Array(surface.info)
    Atomics.add(cells, SurfaceInfoCell.version, SURFACE_INFO_VERSION_STEP)
    Atomics.store(cells, SurfaceInfoCell.width, metrics.width)
    Atomics.store(cells, SurfaceInfoCell.height, metrics.height)
    Atomics.store(cells, SurfaceInfoCell.scale, metrics.scale)
    Atomics.store(cells, SurfaceInfoCell.flags, metrics.flags)
    Atomics.add(cells, SurfaceInfoCell.version, SURFACE_INFO_VERSION_STEP)
  }
  const releaseImageSurface = (imageId: number | undefined) => {
    if (imageId === undefined) return
    const remaining = (imageSurfaceCounts.get(imageId) ?? 1) - 1
    if (remaining <= 0) imageSurfaceCounts.delete(imageId)
    else imageSurfaceCounts.set(imageId, remaining)
  }
  const observers = new SurfaceObservers({
    onChange: (elements, forceClosed) => {
      for (const surface of surfaces.values()) {
        if (!elements.has(surface.element)) continue
        refresh(surface, forceClosed)
      }
    },
  })
  const handleSurfaceRebound = (
    owner: ServiceOwner,
    data: Extract<DisplayServiceReply, { type: typeof ServiceMessageType.surfaceRebound }>,
  ) => {
    const pending = pendingRebinds.get(data.requestId)
    if (!pending) return
    pendingRebinds.delete(data.requestId)
    const { surface: owned, canvas } = pending
    removePendingSink(owned, canvas)
    if (!data.ok) {
      pending.reject(new Error(data.message ?? "Surface rebind failed"))
      return
    }
    if (owned.state !== SurfaceState.transferred) {
      pending.reject(new Error("Surface unavailable"))
      return
    }
    const previousElement = owned.element
    owned.element = canvas
    observers.observe(canvas)
    observers.unobserve(previousElement)
    refresh(owned)
    trackDisposedCanvas(owner, previousElement)
    pending.resolve({ republished: data.republished, retainedLost: data.retainedLost })
  }
  const rebindTransferredSurface = (
    owned: SurfaceOwner,
    canvas: HTMLCanvasElement,
  ): Promise<DisplaySinkRebindResult> => {
    const targetService = liveService()
    const offscreen = canvas.transferControlToOffscreen()
    if (
      disposed ||
      owned.state !== SurfaceState.transferred ||
      service !== targetService ||
      targetService.phase !== "live"
    ) {
      throw new Error("Surface unavailable")
    }
    if (isCanvasOwned(surfaces.values(), canvas)) throw new Error("Canvas already owned")
    const requestId = nextRebind++
    const { promise, resolve, reject } = Promise.withResolvers<DisplaySinkRebindResult>()
    const pendingSinks = owned.pendingSinks ?? (owned.pendingSinks = [])
    pendingSinks.push(canvas)
    pendingRebinds.set(requestId, { surface: owned, canvas, resolve, reject })
    try {
      post(
        {
          type: ServiceMessageType.surfaceRebind,
          id: owned.surface.id,
          requestId,
          canvas: offscreen,
        },
        [offscreen],
      )
    } catch (error) {
      pendingRebinds.delete(requestId)
      removePendingSink(owned, canvas)
      reject(error instanceof Error ? error : new Error(String(error)))
      if (service === targetService && !isDataCloneError(error)) {
        failService(targetService)
      }
    }
    return promise
  }

  const mint = (
    { port, connection }: LaunchPorts,
    selected: SurfaceOwner[],
    primary?: PrimaryImage,
    launch?: GraphicsGrant,
  ) => {
    const { gpu, revocation } = connection
    const id = grantId(nextGrant++)
    let retire!: () => void
    const retired = new Promise<void>((resolve) => {
      retire = resolve
    })
    const hub = (launch && grantPortHub(launch)) ?? new GrantPortHub(port, connection.port)
    const grant: GrantOwner = {
      id,
      binding: undefined,
      hub,
      primary,
      revocation: new Int32Array(revocation),
      surfaces: selected,
      state: "live",
      opens: new Map(),
      closing: new Set(),
      clients: new Map(),
      retire,
      retired,
    }
    for (const surface of selected) surface.holder = id
    grants.set(id, grant)
    retainedGrants.add(grant)
    const publicGrant: DisplayGraphicsGrant = Object.freeze({
      bind: (connectionId: number, surface: DisplaySurface, resizeGeneration: number) =>
        bind(grant, connectionId, surface, resizeGeneration),
      connection,
      dispose: () => revoke(grant),
      retired: () => retired,
    })
    if (!launch) registerGrantPortHub(publicGrant, hub)
    const open = (data: unknown) =>
      handleGrantMessage(
        data,
        grant,
        launch ?? publicGrant,
        gpu,
        commandBytes,
        completionBytes,
        attach,
        revoke,
        () => service,
        post,
        failService,
      )
    hub.setHandler(open)
    return { grant: publicGrant, open }
  }

  let softwareImages = 0
  function checkQuota(imageId: number | undefined) {
    if (surfaces.size + softwareImages + retainedSurfaceCount >= DISPLAY_SURFACE_LIMIT)
      throw new RangeError("Display surface limit")
    if (imageId !== undefined) {
      if (!Number.isSafeInteger(imageId) || imageId < 1)
        throw new RangeError("Invalid surface image identity")
      const used =
        (imageSurfaceCounts.get(imageId) ?? 0) + (retainedImageSurfaceCounts.get(imageId) ?? 0)
      if (used >= DISPLAY_IMAGE_SURFACE_LIMIT) throw new RangeError("Image display surface limit")
    }
  }
  const display: RuntimeDisplay = Object.freeze({
    async createShmOutput(imageId: number, width: number, height: number) {
      assertLive()
      if (!Number.isSafeInteger(imageId) || imageId < 1) throw new RangeError("Invalid image owner")
      checkQuota(imageId)
      const owner = activate()
      return revisions.outputs.open(
        {
          serviceDrained: () => owner.retirementStarted.then((retirement) => retirement.settled),
          claim(key) {
            assertLive()
            checkQuota(key)
            if (nextSurface > 0xffffffff) throw new RangeError("Surface identities exhausted")
            softwareImages++
            imageSurfaceCounts.set(key, (imageSurfaceCounts.get(key) ?? 0) + 1)
            return nextSurface++
          },
          release(key) {
            softwareImages--
            releaseImageSurface(key)
          },
          post(request, transfer) {
            if (service !== owner) throw new Error("Expired service")
            try {
              post({ type: ServiceMessageType.output, request }, transfer)
            } catch (error) {
              if (!isDataCloneError(error)) failService(owner)
              throw error
            }
          },
        },
        imageId,
        width,
        height,
      )
    },
    formats: DisplayPixelFormat,
    errorCodes: DisplayShmErrorCode,
    createSurface(
      element: HTMLCanvasElement,
      surfaceOptions: DisplaySurfaceOptions = {},
    ): DisplaySurface {
      assertLive()
      const imageId = surfaceOptions.imageId
      checkQuota(imageId)
      if (isCanvasOwned(surfaces.values(), element)) throw new Error("Canvas already owned")
      if (nextSurface > 0xffffffff) throw new RangeError("Surface identities exhausted")
      const id = nextSurface++
      const surface: DisplaySurface = Object.freeze({
        id,
        presentShm(frame: DisplayShmFrame): Promise<void> {
          assertLive()
          activate()
          ensureAttachedForDisplay([owned])
          const requestId = nextPresent++
          const { promise, resolve, reject } = Promise.withResolvers<void>()
          pendingPresents.set(requestId, { surfaceId: id, resolve, reject })
          try {
            post({ type: ServiceMessageType.shmPresent, id, frame, requestId }, [frame.pixels])
          } catch (error) {
            pendingPresents.delete(requestId)
            reject(error instanceof Error ? error : new Error(String(error)))
            if (service && !isDataCloneError(error)) {
              failService(service)
            }
          }
          return promise
        },
        async rebindSink(canvas: HTMLCanvasElement): Promise<DisplaySinkRebindResult> {
          assertLive()
          if (
            owned.state === SurfaceState.disposed ||
            owned.state === SurfaceState.lost ||
            owned.state === SurfaceState.transferring
          ) {
            throw new Error("Surface unavailable")
          }
          assertCanvasElement(canvas)
          if (isCanvasOwned(surfaces.values(), canvas)) throw new Error("Canvas already owned")
          assertLiveCanvasWindow(canvas)
          if (owned.state === SurfaceState.local) {
            const previousElement = owned.element
            owned.element = canvas
            observers.observe(canvas)
            observers.unobserve(previousElement)
            refresh(owned)
            return { republished: false, retainedLost: false }
          }
          return rebindTransferredSurface(owned, canvas)
        },
        unmap() {
          if (owned.state === SurfaceState.disposed) return
          revisions.cancelSurface(id, "Surface unmapped")
          if (owned.state !== SurfaceState.transferred || !service || service.phase !== "live")
            return
          try {
            post({ type: ServiceMessageType.surfaceUnmap, id })
          } catch {
            failService(service)
          }
        },
        dispose() {
          if (owned.state === SurfaceState.disposed) return
          const wasTransferred = owned.state === SurfaceState.transferred
          revisions.cancelSurface(id, "Surface disposed")
          rejectPresentsForSurface(id, "Surface disposed")
          rejectRebindsForSurface(id, "Surface disposed")
          if (owned.holder !== undefined) {
            const grant = grants.get(owned.holder)
            if (grant) grant.surfaces.splice(grant.surfaces.indexOf(owned), 1)
          }
          bindings.disposeSurface(id)
          owned.state = SurfaceState.disposed
          observers.unobserve(owned.element)
          surfaces.delete(id)
          releaseImageSurface(imageId)
          const pendingSinks = owned.pendingSinks
          owned.pendingSinks = undefined
          if (!service) return
          if (wasTransferred) trackSurfaceDisposedCanvases(service, owned.element, pendingSinks)
          try {
            post({ type: ServiceMessageType.surfaceDispose, id })
          } catch {
            failService(service)
          }
        },
      })
      const owned: SurfaceOwner = {
        surface,
        element,
        pendingSinks: undefined,
        info: allocateSharedControl(64),
        imageId,
        holder: undefined,
        state: SurfaceState.local,
      }
      surfaces.set(id, owned)
      if (imageId !== undefined)
        imageSurfaceCounts.set(imageId, (imageSurfaceCounts.get(imageId) ?? 0) + 1)
      refresh(owned)
      observers.observe(element)
      return surface
    },
    stageRevision(
      group: number,
      revision: number,
      updates: readonly DisplayGroupSurfaceUpdate[],
    ): Promise<DisplayRevisionCommit> {
      assertLive()
      const owners = resolveUpdateOwners(surfaces, updates)
      activate()
      ensureAttachedForDisplay(owners)
      const pending = revisions.stage(
        group,
        revision,
        owners.map((owner) => owner.surface.id),
      )
      const serviceUpdates: ServiceShmUpdate[] = updates.map((update) => ({
        id: update.surface.id,
        frame: update.frame,
      }))
      const transfers = uniqueBuffers(updates)
      try {
        post(
          { type: ServiceMessageType.shmStage, group, revision, updates: serviceUpdates },
          transfers,
        )
      } catch (error) {
        revisions.markFailed(
          group,
          revision,
          error instanceof Error ? error.message : String(error),
        )
        if (service && !isDataCloneError(error)) {
          failService(service)
        }
      }
      return pending
    },
    grant(configuration: Parameters<RuntimeDisplay["grant"]>[0]): DisplayGraphicsGrant {
      assertLive()
      const gpu = configuration.gpu
      if (typeof gpu !== "boolean") throw new TypeError("GPU grant must be explicit")
      if (configuration.surfaces.length > DISPLAY_IMAGE_SURFACE_LIMIT)
        throw new RangeError("Image display surface limit")
      const selected = configuration.surfaces.map((surface) => {
        const owner = surfaces.get(surface.id)
        if (
          !owner ||
          owner.surface !== surface ||
          owner.state === SurfaceState.lost ||
          bindings.holds(surface.id) ||
          owner.holder !== undefined
        )
          throw new Error("Surface unavailable")
        return owner
      })
      if (new Set(selected).size !== selected.length) throw new Error("Duplicate surface")
      const ports = createLaunchPorts(
        commandBytes,
        completionBytes,
        gpu,
        selected.map((surface) => ({ id: surface.surface.id, info: surface.info })),
      )
      return mint(ports, selected).grant
    },
    createGraphicsSession(onOpen: (client: DisplayGpuClient) => void) {
      assertLive()
      return createGraphicsSession(
        display,
        lifetime.signal,
        onOpen,
        commandBytes,
        completionBytes,
        (ports, image, launch) => {
          assertLive()
          graphicsLaunchRetention(launch)
          return mint(ports, [], image, launch)
        },
      )
    },
  })
  const requestServiceCleanup = (owner: ServiceOwner & { worker: Worker }): Promise<void> => {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    owner.cleanup = { resolve, reject }
    try {
      owner.worker.postMessage({ type: ServiceMessageType.dispose })
    } catch {
      owner.cleanup = undefined
      failService(owner)
      return owner.retirement!.settled
    }
    return Promise.race([promise, owner.retirementStarted.then((failure) => failure.settled)])
  }
  const runHealthyCleanup = async (owner: ServiceOwner | undefined): Promise<unknown> => {
    if (!owner || owner.retirement || owner.phase !== "live" || !boundService(owner))
      return undefined
    try {
      await requestServiceCleanup(owner)
      return undefined
    } catch (error) {
      return error
    }
  }
  const suspend = () => {
    disposed = true
    lifetime.abort()
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    observers.dispose()
    revisions.failAll("Display disposed")
    rejectAllPresents("Display disposed")
    rejectAllRebinds("Display disposed")
    for (const grant of Array.from(grants.values())) revoke(grant)
  }
  return {
    display,
    retained: () => retained || (service !== undefined && service.phase !== "joined"),
    suspend,
    dispose(): Promise<void> {
      if (disposal) return disposal
      const retiring = Promise.all(Array.from(grants.values(), (grant) => grant.retired))
      const owner = service
      disposal = Promise.resolve()
        .then(async () => {
          // Healthy grant and display cleanup need the service reader gate until acknowledged.
          await (owner
            ? Promise.race([retiring, owner.retirementStarted.then((failure) => failure.settled)])
            : retiring)
          const cleanupError = await runHealthyCleanup(owner)
          await (owner ? retireService(owner).settled : undefined)
          surfaces.clear()
          imageSurfaceCounts.clear()
          retainedImageSurfaceCounts.clear()
          retainedSurfaceCount = 0
          if (cleanupError !== undefined) throw cleanupError
        })
        .catch((error: unknown) => {
          retained = true
          throw error
        })
      void disposal.catch(() => {})
      suspend()
      return disposal
    },
  }
}

function handleGrantMessage(
  data: unknown,
  grant: GrantOwner,
  publicGrant: GraphicsGrant,
  gpu: boolean,
  commandBytes: number,
  completionBytes: number,
  attach: (grant: GrantOwner, open: GraphicsOpen) => void,
  revoke: (grant: GrantOwner) => void,
  currentService: () => ServiceOwner | undefined,
  post: (message: DisplayServiceRequest, transfer?: Transferable[]) => void,
  failService: (owner: ServiceOwner) => void,
): void {
  if (grant.state !== "live") return
  if (validGraphicsOpen(data, commandBytes, completionBytes)) {
    const resolved = grant.hub.resolveSharedOpen(data)
    if (!gpu || !resolved || grant.opens.has(resolved.id) || !admitsOpen(grant)) {
      settleGraphicsOpen(data, GPU_ERRNO.invalid, GPU_TERMINAL.protocol)
      return
    }
    if (!grant.hub.claimSharedOpen()) {
      settleGraphicsOpen(resolved, GPU_ERRNO.terminal, GPU_TERMINAL.closed)
      return
    }
    try {
      graphicsLaunchRetention(publicGrant)
    } catch {
      settleGraphicsOpen(resolved, GPU_ERRNO.terminal, GPU_TERMINAL.service)
      revoke(grant)
      return
    }
    attach(grant, resolved)
    return
  }
  const active = currentService()
  if (
    !active ||
    typeof data !== "object" ||
    data === null ||
    !("type" in data) ||
    data.type !== GraphicsMessage.CLOSE ||
    !("id" in data) ||
    typeof data.id !== "number"
  )
    return
  if (grant.opens.has(data.id)) grant.closing.add(data.id)
  try {
    post({ type: ServiceMessageType.close, grant: grant.id, id: data.id })
  } catch {
    failService(active)
  }
}

/**
 * A closed connection stays on record until the service reports it, so that it is still announced
 * and ended, but it no longer takes the place of the next one. The service retires it before it
 * admits that one.
 */
function admitsOpen(grant: GrantOwner): boolean {
  if (grant.opens.size >= GRANT_OPEN_RECORD_LIMIT) return false
  const limit = grant.primary || grant.hub.hasSharedOpen ? 1 : GPU_CONNECTION_LIMIT
  return grant.opens.size - grant.closing.size < limit
}

function resolveUpdateOwners(
  surfaces: ReadonlyMap<number, SurfaceOwner>,
  updates: readonly DisplayGroupSurfaceUpdate[],
): SurfaceOwner[] {
  const seen = new Set<number>()
  const owners: SurfaceOwner[] = []
  for (const update of updates) {
    const owner = surfaces.get(update.surface.id)
    if (
      !owner ||
      owner.surface !== update.surface ||
      owner.state === SurfaceState.lost ||
      owner.state === SurfaceState.disposed
    )
      throw new Error("Surface unavailable")
    if (seen.has(update.surface.id)) throw new Error("Duplicate surface in revision")
    seen.add(update.surface.id)
    owners.push(owner)
  }
  return owners
}

function uniqueBuffers(updates: readonly DisplayGroupSurfaceUpdate[]): Transferable[] {
  const seen = new Set<ArrayBuffer>()
  const transfers: Transferable[] = []
  for (const update of updates) {
    if (seen.has(update.frame.pixels)) continue
    seen.add(update.frame.pixels)
    transfers.push(update.frame.pixels)
  }
  return transfers
}

function boundService(owner: ServiceOwner): owner is ServiceOwner & { worker: Worker } {
  return owner.worker !== undefined
}

function revokeExposed(grant: GrantOwner, opens: ReadonlySet<GraphicsOpen>): void {
  if (grant.state === "retired") return
  grant.state = "revoking"
  // Select service failure before revocation lets a guest select its generic reason.
  grant.hub.settleShared(GPU_TERMINAL.service)
  for (const open of opens) settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.service)
  Atomics.store(grant.revocation, GrantRevocation.flag, GrantRevocation.revoked)
  Atomics.notify(grant.revocation, GrantRevocation.flag)
}

async function joinServiceReaders(
  owner: ServiceOwner,
  closed: ReturnType<ServiceReaderFence["close"]>,
  finish: (grant: GrantOwner) => void,
): Promise<JoinedServiceReaders> {
  const proof = await closed.join()
  if (!closed.accepts(proof)) throw new Error("Wrong display service reader proof")
  for (const [grant, opens] of owner.exposed) {
    if (grant.state === "retired") continue
    for (const open of opens) settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.service)
    finish(grant)
  }
  owner.phase = "joined"
  return proof
}

function ringSize(bytes: number): number {
  if (!Number.isInteger(bytes) || bytes < 64 || bytes > 16 * 1024 * 1024 || bytes & (bytes - 1))
    throw new RangeError("Invalid graphics ring size")
  return bytes
}

function grantId(value: number): GrantId {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("Grant identities exhausted")
  return value as GrantId
}

function serviceIncarnation(value: number): ServiceIncarnation {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError("Service identities exhausted")
  return value as ServiceIncarnation
}

function isDataCloneError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "DataCloneError"
}

function createDisplayWorker(options: DisplayOwnerOptions): Worker {
  return createModuleWorker(serviceWorkerSource(RuntimeService.Display, options.worker))
}
