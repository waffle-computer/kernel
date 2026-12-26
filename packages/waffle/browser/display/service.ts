import { settleGraphicsOpen, validGraphicsOpen } from "./open.js"
import {
  DisplayShmError,
  DisplayShmErrorCode,
  GPU_ERRNO,
  GPU_TERMINAL,
  OpenControl,
  OpenStatus,
  RECORD_RING_HEADER_BYTES,
  type DisplayShmFrame,
  type GraphicsOpen,
} from "./protocol.js"
import {
  ServiceMessageType,
  type GpuBindingRequest,
  type DisplayPresentationTarget,
  type DisplayServiceReply,
  type DisplayServiceRequest,
  type ServiceBootstrap,
  type ServiceSurface,
} from "./service-protocol.js"
import { attachServiceAccess, ServiceRun, type ServiceAccess } from "./service-readers.js"
import { DisplaySurfaces, type CanceledRevision, type DisplaySurfacesOptions } from "./surfaces.js"

const GrantPhase = Object.freeze({
  live: "live",
  sealed: "sealed",
  readyToAck: "ready-to-ack",
  retired: "retired",
  retained: "retained",
} as const)
type GrantPhase = (typeof GrantPhase)[keyof typeof GrantPhase]

interface DisplayGrant {
  readonly opening: Set<GraphicsOpen>
  phase: GrantPhase
  active: number
  primary?: number
  handedToGpu: boolean
}

interface DisplayGpuSnapshot {
  readonly connections: number
  readonly devicesLive: number
  readonly slices: number
  readonly cleanupFailures: number
  readonly heapBytes: number
  readonly frameTexturesCreated: number
  readonly presents: number
  readonly gpuBindings: number
  readonly presentCanvasesLive: number
  readonly frameTexturesLive: number
}

export interface DisplayGpuBackend {
  admitOpen(grantId: number, open: GraphicsOpen, surfaceIds: readonly number[]): boolean
  closeConnection(grantId: number, id: number): void
  revokeGrant(grantId: number): void
  binding(request: GpuBindingRequest, reply: (ok: boolean) => void): void
  invalidateSurface(surfaceId: number): readonly number[]
  isGrantActive(grantId: number): boolean
  markGrantRetained(grantId: number): void
  snapshot(): DisplayGpuSnapshot
  dispose(): Promise<void>
}

export interface DisplayGpuModule {
  createGpuService(
    send: (message: DisplayServiceReply) => void,
    options: {
      readonly access: ServiceAccess
      readonly presentation: DisplayPresentationTarget
      readonly root?: object
      readonly createTaskChannel?: () => MessageChannel
    },
  ): DisplayGpuBackend
}

type PendingGpuAction =
  | {
      readonly kind: "open"
      readonly grant: number
      readonly open: GraphicsOpen
      readonly surfaceIds: readonly number[]
    }
  | { readonly kind: "close"; readonly grant: number; readonly id: number }

export interface DisplayServiceOptions extends Pick<
  DisplaySurfacesOptions,
  "suppressTransfer" | "pixelMemoryLimit" | "createScratchCanvas"
> {
  readonly access: ServiceAccess
  readonly root?: object
  /** Optional synchronous GPU module for tests or instrumented fixtures; production loads lazily. */
  readonly gpu?: DisplayGpuModule
  /** Optional lazy GPU loader override (defaults to dynamic import of `../gpu/service.js`). */
  readonly loadGpu?: () => Promise<DisplayGpuModule>
}

const emptyGpuSnapshot: DisplayGpuSnapshot = Object.freeze({
  connections: 0,
  devicesLive: 0,
  slices: 0,
  cleanupFailures: 0,
  heapBytes: 0,
  frameTexturesCreated: 0,
  presents: 0,
  gpuBindings: 0,
  presentCanvasesLive: 0,
  frameTexturesLive: 0,
})

async function defaultLoadGpu(): Promise<DisplayGpuModule> {
  return import("../gpu/service.js")
}

/**
 * Single dedicated display worker service. Owns visible canvases, SHM presentation,
 * rAF revision staging/latching, and frame ticks. Loads WebGPU replay lazily only on GPU open.
 */
export class DisplayService {
  readonly #surfaces: DisplaySurfaces
  readonly #presentation: DisplayPresentationTarget
  readonly #grants = new Map<number, DisplayGrant>()
  readonly #surfaceDisposals = new Map<number, readonly number[]>()
  readonly #registerErrors = new Map<number, unknown>()
  readonly #pendingGpu: PendingGpuAction[] = []
  readonly #channelConstructor: typeof MessageChannel
  readonly #tasks: MessageChannel
  readonly #loadGpu: () => Promise<DisplayGpuModule>
  readonly #failures: unknown[] = []
  #gpu: DisplayGpuBackend | undefined
  #gpuLoading: Promise<void> | undefined
  #gpuDisposalDone = true
  #scheduled = false
  #live = true
  #disposing = false
  #disposal: Promise<void> | undefined
  #disposed: (() => void) | undefined
  #rejectDispose: ((error: unknown) => void) | undefined

  constructor(
    readonly send: (message: DisplayServiceReply, transfer?: Transferable[]) => void,
    private readonly options: DisplayServiceOptions,
  ) {
    this.#channelConstructor = MessageChannel
    this.#tasks = new this.#channelConstructor()
    this.#loadGpu = options.loadGpu ?? defaultLoadGpu
    this.#surfaces = new DisplaySurfaces({
      suppressTransfer: options.suppressTransfer,
      pixelMemoryLimit: options.pixelMemoryLimit,
      createScratchCanvas: options.createScratchCanvas,
      accepting: () => this.#acceptingSurfaces(),
      wake: () => this.#surfaceIdle(),
    })
    this.#presentation = this.#surfaces.presentationTarget()
    this.#tasks.port1.onmessage = () => this.#turn()
  }

  get surfaces(): DisplaySurfaces {
    return this.#surfaces
  }

  get gpuLoaded(): boolean {
    return this.#gpu !== undefined
  }

  receive(message: DisplayServiceRequest): void {
    this.options.access.run(() => {
      this.#receive(message)
      return undefined
    })
  }

  #receive(message: DisplayServiceRequest): void {
    if (!this.#live || this.#disposing) return
    switch (message.type) {
      case ServiceMessageType.output:
        if (this.#surfaceDisposals.size) this.#disposeQueuedSurfaces()
        this.#surfaces.outputs.receive(message.request, (receipt, transfer) =>
          this.send({ type: ServiceMessageType.output, receipt }, transfer),
        )
        return
      case ServiceMessageType.surfaceRegister:
        this.#registerSurface(message.id, message.imageId)
        return
      case ServiceMessageType.surfaceAttach:
        this.#attachSurfaces(message.surfaces)
        return
      case ServiceMessageType.surfaceUnmap:
        this.#unmapSurface(message.id)
        return
      case ServiceMessageType.surfaceRebind:
        this.#rebindSurface(message.id, message.requestId, message.canvas)
        return
      case ServiceMessageType.surfaceDispose:
        this.#disposeSurface(message.id)
        return
      case ServiceMessageType.shmPresent:
        this.#presentShm(message.id, message.frame, message.requestId)
        return
      case ServiceMessageType.shmStage:
        this.#stageShm(message.group, message.revision, message.updates)
        return
      case ServiceMessageType.latch:
        this.#latch(message.group, message.revision)
        return
      case ServiceMessageType.tick:
        this.#surfaces.tick()
        return
      case ServiceMessageType.gpuBind:
      case ServiceMessageType.gpuUnbind:
      case ServiceMessageType.gpuCommit:
      case ServiceMessageType.gpuAbandon:
        this.#binding(message)
        return
      case ServiceMessageType.dispose:
        this.#disposeFromHost()
        return
      case ServiceMessageType.open:
        this.#admitOpen(message)
        return
      case ServiceMessageType.close:
        this.#closeGpu(message.grant, message.id)
        return
      case ServiceMessageType.revoke:
        this.#revoke(message.grant)
        return
      default: {
        const exhaustive: never = message
        throw new Error(String(exhaustive))
      }
    }
  }

  #binding(request: GpuBindingRequest): void {
    const grant = this.#grants.get(request.grant)
    const reply = (ok: boolean) =>
      this.send({ type: ServiceMessageType.gpuResult, requestId: request.requestId, ok })
    if (!this.#gpu || grant?.phase !== GrantPhase.live || !grant.handedToGpu) return reply(false)
    this.#gpu.binding(request, reply)
  }

  #registerSurface(id: number, imageId: number | undefined): void {
    this.#disposeQueuedSurfaces()
    this.#registerErrors.delete(id)
    try {
      this.#surfaces.register(id, imageId)
    } catch (error) {
      this.#registerErrors.set(id, error)
    }
  }

  #attachSurfaces(surfaces: readonly ServiceSurface[]): void {
    try {
      this.#surfaces.attach(surfaces)
    } catch {
      // Isolated attachment failures must not retire unrelated surfaces sharing this worker.
    }
  }

  #unmapSurface(id: number): void {
    const canceled = this.#surfaces.unmap(id)
    this.#notifyCanceledRevisions(canceled, "Surface unmapped before revision latch")
  }

  #rebindSurface(id: number, requestId: number, canvas: OffscreenCanvas): void {
    const result = this.#surfaces.rebindSink(id, canvas)
    this.send({
      type: ServiceMessageType.surfaceRebound,
      id,
      requestId,
      ok: result.ok,
      republished: result.republished,
      retainedLost: result.retainedLost,
      ...(result.message !== undefined ? { message: result.message } : {}),
    })
  }

  #presentShm(id: number, frame: DisplayShmFrame, requestId?: number): void {
    try {
      const registerError = this.#registerErrors.get(id)
      if (registerError !== undefined) throw registerError
      this.#surfaces.presentShm(id, frame)
      if (requestId !== undefined) {
        this.send({ type: ServiceMessageType.shmPresented, id, requestId })
      }
    } catch (error) {
      this.send({
        type: ServiceMessageType.shmPresentFailed,
        id,
        ...(requestId !== undefined ? { requestId } : {}),
        code: classifyShmError(error),
        message: errorMessage(error),
      })
    }
  }

  #stageShm(
    group: number,
    revision: number,
    updates: Extract<
      DisplayServiceRequest,
      { type: typeof ServiceMessageType.shmStage }
    >["updates"],
  ): void {
    try {
      for (const update of updates) {
        const registerError = this.#registerErrors.get(update.id)
        if (registerError !== undefined) throw registerError
      }
      this.#surfaces.stageShmRevision(group, revision, updates)
      this.send({ type: ServiceMessageType.revisionReady, group, revision })
    } catch (error) {
      this.send({
        type: ServiceMessageType.revisionFailed,
        group,
        revision,
        code: classifyShmError(error),
        message: errorMessage(error),
      })
    }
  }

  #latch(group: number, revision: number): void {
    try {
      this.#surfaces.latchRevision(group, revision)
      this.send({ type: ServiceMessageType.revisionLatched, group, revision })
    } catch (error) {
      this.send({
        type: ServiceMessageType.revisionFailed,
        group,
        revision,
        code: classifyShmError(error),
        message: errorMessage(error),
      })
    }
  }

  #notifyCanceledRevisions(canceled: readonly CanceledRevision[], message: string): void {
    for (const item of canceled) {
      this.send({
        type: ServiceMessageType.revisionFailed,
        group: item.group,
        revision: item.revision,
        code: DisplayShmErrorCode.surfaceUnavailable,
        message,
      })
    }
  }

  #disposeFromHost(): void {
    void this.dispose().then(
      async () => {
        const clearDeadline = this.#surfaces.consumeVisibleClear()
          ? await flushWorkerPresentation()
          : undefined
        this.send({ type: ServiceMessageType.disposed, clearDeadline })
      },
      () => this.send({ type: ServiceMessageType.disposed, failed: true }),
    )
  }

  #grant(id: number): DisplayGrant {
    let grant = this.#grants.get(id)
    if (!grant) {
      grant = {
        opening: new Set(),
        phase: GrantPhase.live,
        active: 0,
        handedToGpu: false,
      }
      this.#grants.set(id, grant)
    }
    return grant
  }

  #admitOpen(
    message: Extract<DisplayServiceRequest, { type: typeof ServiceMessageType.open }>,
  ): void {
    const grant = this.#grant(message.grant)
    if (grant.phase !== GrantPhase.live) {
      try {
        this.#surfaces.attach(message.surfaces.filter((surface) => surface.canvas !== undefined))
      } catch {
        // Ownership failures never authorize access to the retired command envelope.
      }
      return
    }
    grant.active++
    try {
      this.#openInFrame(message, grant)
    } finally {
      grant.active--
      if (grant.phase !== GrantPhase.live && grant.active === 0) this.#schedule()
    }
  }

  #openInFrame(
    message: Extract<DisplayServiceRequest, { type: typeof ServiceMessageType.open }>,
    grant: DisplayGrant,
  ): void {
    const open = message.open
    const valid = validGraphicsOpen(
      open,
      open.commands.byteLength - RECORD_RING_HEADER_BYTES,
      open.replies.byteLength - RECORD_RING_HEADER_BYTES,
    )
    if (valid) grant.opening.add(open)
    let attached = true
    try {
      this.#surfaces.attach(message.surfaces)
    } catch {
      attached = false
    }
    if (grant.phase !== GrantPhase.live || !this.#acceptingSurfaces()) return
    if (!valid) return
    if (!attached) {
      grant.opening.delete(open)
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.service, true)
      return
    }
    if (message.primary) grant.primary = open.id
    const surfaceIds = message.surfaces.map((surface) => surface.id)
    this.#forwardGpuOpen(message.grant, grant, open, surfaceIds)
  }

  #forwardGpuOpen(
    grantId: number,
    grant: DisplayGrant,
    open: GraphicsOpen,
    surfaceIds: readonly number[],
  ): void {
    if (!this.#gpu && this.options.gpu) {
      this.#gpu = this.#createGpuBackend(this.options.gpu)
    }
    if (this.#gpu) {
      grant.opening.delete(open)
      grant.handedToGpu = true
      const admitted = this.#gpu.admitOpen(grantId, open, surfaceIds)
      this.#notifyPrimary(grantId, grant, open, admitted)
      return
    }
    this.#pendingGpu.push({ kind: "open", grant: grantId, open, surfaceIds })
    this.#ensureGpuLoaded()
  }

  #ensureGpuLoaded(): void {
    if (this.#gpu || this.#gpuLoading) return
    this.#gpuLoading = this.#loadGpu().then(
      (module) => {
        this.#gpuLoading = undefined
        this.#onGpuLoaded(module)
      },
      () => {
        this.#gpuLoading = undefined
        this.#onGpuLoadFailed()
      },
    )
  }

  #onGpuLoaded(module: DisplayGpuModule): void {
    this.options.access.run(() => {
      if (!this.#live || this.#disposing) {
        this.#failPendingGpu(GPU_TERMINAL.service)
        return undefined
      }
      this.#gpu = this.#createGpuBackend(module)
      const queued = this.#pendingGpu.splice(0)
      for (const action of queued) this.#replayQueuedGpu(action)
      return undefined
    })
  }

  #replayQueuedGpu(action: PendingGpuAction): void {
    if (!this.#gpu) return
    const grant = this.#grants.get(action.grant)
    if (action.kind === "close") {
      if (grant?.handedToGpu) this.#gpu.closeConnection(action.grant, action.id)
      return
    }
    if (!grant || grant.phase !== GrantPhase.live || !grant.opening.has(action.open)) return
    grant.opening.delete(action.open)
    grant.handedToGpu = true
    const admitted = this.#gpu.admitOpen(action.grant, action.open, action.surfaceIds)
    this.#notifyPrimary(action.grant, grant, action.open, admitted)
  }

  #notifyPrimary(id: number, grant: DisplayGrant, open: GraphicsOpen, admitted: boolean): void {
    if (grant.primary !== open.id || grant.phase !== GrantPhase.live) return
    const status = Atomics.load(new Int32Array(open.control), OpenControl.status)
    if (admitted || status === OpenStatus.open)
      this.send({ type: ServiceMessageType.gpuOpened, grant: id, id: open.id })
    if (status < OpenStatus.pending)
      this.send({ type: ServiceMessageType.closed, grant: id, id: open.id })
  }

  #onGpuLoadFailed(): void {
    this.options.access.run(() => {
      this.#failPendingGpu(GPU_TERMINAL.service)
      return undefined
    })
  }

  #failPendingGpu(reason: number): void {
    const queued = this.#pendingGpu.splice(0)
    for (const action of queued) {
      if (action.kind !== "open") continue
      const grant = this.#grants.get(action.grant)
      if (!grant || grant.phase !== GrantPhase.live || !grant.opening.delete(action.open)) continue
      settleGraphicsOpen(action.open, GPU_ERRNO.terminal, reason, true)
    }
  }

  #dropPendingGpuForGrant(grantId: number): void {
    let write = 0
    for (const action of this.#pendingGpu) {
      if (action.grant === grantId) continue
      this.#pendingGpu[write++] = action
    }
    this.#pendingGpu.length = write
  }

  #createGpuBackend(module: DisplayGpuModule): DisplayGpuBackend {
    const Channel = this.#channelConstructor
    return module.createGpuService((reply) => this.send(reply), {
      access: this.options.access,
      presentation: this.#presentation,
      root: this.options.root,
      createTaskChannel: () => new Channel(),
    })
  }

  #closeGpu(grantId: number, id: number): void {
    if (this.#gpu) {
      this.#gpu.closeConnection(grantId, id)
      return
    }
    if (this.#gpuLoading && this.#grants.get(grantId)?.phase === GrantPhase.live) {
      this.#pendingGpu.push({ kind: "close", grant: grantId, id })
    }
  }

  #revoke(grantId: number): void {
    const grant = this.#grant(grantId)
    if (grant.phase !== GrantPhase.live) return
    grant.phase = GrantPhase.sealed
    if (grant.handedToGpu && this.#gpu) {
      this.#gpu.revokeGrant(grantId)
      return
    }
    this.#schedule()
  }

  #disposeSurface(id: number): void {
    this.#registerErrors.delete(id)
    const canceled = this.#surfaces.cancelStagedForSurface(id)
    this.#notifyCanceledRevisions(canceled, "Surface disposed before revision latch")
    if (!this.#surfaces.invalidate(id) || this.#surfaceDisposals.has(id)) return
    const gpuGrants = this.#gpu ? this.#gpu.invalidateSurface(id) : []
    this.#surfaceDisposals.set(id, gpuGrants)
    this.#disposeQueuedSurface(id, gpuGrants)
    if (this.#surfaceDisposals.has(id)) this.#schedule()
  }

  #disposeQueuedSurfaces(): void {
    for (const [id, grantIds] of Array.from(this.#surfaceDisposals)) {
      this.#disposeQueuedSurface(id, grantIds)
    }
  }

  #disposeQueuedSurface(id: number, grantIds: readonly number[]): void {
    if (grantIds.some((grantId) => this.#isGrantBusy(grantId))) return
    const imageId = this.#surfaces.imageIdOf(id)
    try {
      if (this.#surfaces.dispose(id)) this.#surfaceDisposals.delete(id)
    } catch {
      this.#surfaceDisposals.delete(id)
      for (const grantId of grantIds) this.#retainGrant(grantId)
      this.send({
        type: ServiceMessageType.surfaceRetained,
        id,
        ...(imageId !== undefined ? { imageId } : {}),
      })
    }
  }

  #isGrantBusy(grantId: number): boolean {
    const grant = this.#grants.get(grantId)
    if (grant && grant.active > 0) return true
    return this.#gpu?.isGrantActive(grantId) ?? false
  }

  #retainGrant(grantId: number): void {
    const grant = this.#grant(grantId)
    grant.phase = GrantPhase.retained
    if (grant.handedToGpu && this.#gpu) {
      this.#gpu.markGrantRetained(grantId)
      return
    }
    this.send({ type: ServiceMessageType.retirementFailed, grant: grantId })
  }

  #acceptingSurfaces(): boolean {
    return (
      this.#live && !this.#disposing && this.options.access.run(() => undefined) === ServiceRun.ran
    )
  }

  #surfaceIdle(): void {
    if (this.#disposing && this.options.access.run(() => undefined) === ServiceRun.closed) {
      this.#finishDispose()
      return
    }
    this.#schedule()
  }

  #schedule(): void {
    if (this.#scheduled || !this.#live) return
    this.#scheduled = true
    this.#tasks.port2.postMessage(null)
  }

  #turn(): void {
    this.#scheduled = false
    this.options.access.run(() => {
      this.#admittedTurn()
      return undefined
    })
  }

  #admittedTurn(): void {
    if (!this.#live) return
    this.#retireQueued()
  }

  #retireQueued(): void {
    const acknowledgements = Array.from(this.#grants).filter(
      ([, grant]) => !grant.handedToGpu && grant.phase === GrantPhase.readyToAck,
    )
    this.#disposeQueuedSurfaces()
    for (const [id, grant] of this.#grants) this.#readyDisplayGrant(id, grant)
    for (const [id, grant] of acknowledgements) {
      if (grant.phase !== GrantPhase.readyToAck || grant.active > 0 || grant.opening.size > 0)
        continue
      grant.phase = GrantPhase.retired
      this.send({ type: ServiceMessageType.retired, grant: id })
    }
    if (this.#disposing && !this.#surfaceDisposals.size && this.#gpuDisposalDone) {
      this.#finishDispose()
    }
  }

  #readyDisplayGrant(id: number, grant: DisplayGrant): void {
    if (grant.handedToGpu || grant.phase !== GrantPhase.sealed || grant.active > 0) return
    this.#dropPendingGpuForGrant(id)
    for (const open of grant.opening)
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.revoked, true)
    grant.opening.clear()
    grant.phase = GrantPhase.readyToAck
    this.#schedule()
  }

  snapshot() {
    const gpu = this.#gpu ? this.#gpu.snapshot() : emptyGpuSnapshot
    const surfaces = this.#surfaces.snapshot()
    return {
      ...gpu,
      ...surfaces,
      cleanupFailures: this.#failures.length + gpu.cleanupFailures + this.#surfaces.failures.length,
      gpuLoaded: this.#gpu !== undefined,
    }
  }

  dispose(): Promise<void> {
    if (this.#disposal) return this.#disposal
    this.#disposal = new Promise<void>((resolve, reject) => {
      this.#disposed = resolve
      this.#rejectDispose = reject
    })
    void this.#disposal.catch(() => {})
    this.#disposing = true
    this.#surfaces.invalidateAll()
    const admitted = this.options.access.run(() => {
      this.#failPendingGpu(GPU_TERMINAL.service)
      for (const id of this.#grants.keys()) this.#revoke(id)
      this.#startGpuDispose()
      this.#schedule()
      return undefined
    })
    if (admitted === ServiceRun.closed) {
      this.#pendingGpu.length = 0
      this.#startGpuDispose()
      this.#finishDispose()
    }
    return this.#disposal
  }

  #startGpuDispose(): void {
    if (!this.#gpu) return
    this.#gpuDisposalDone = false
    const disposal = this.#gpu.dispose()
    void disposal.then(
      () => {
        this.#gpuDisposalDone = true
        this.#afterGpuDispose()
      },
      (error: unknown) => {
        this.#failures.push(error)
        this.#gpuDisposalDone = true
        this.#afterGpuDispose()
      },
    )
  }

  #afterGpuDispose(): void {
    if (
      this.options.access.run(() => undefined) === ServiceRun.closed ||
      !this.#surfaceDisposals.size
    ) {
      this.#finishDispose()
      return
    }
    this.#schedule()
  }

  #finishDispose(): void {
    if (!this.#live) return
    if (this.#surfaces.outputs.active || this.#surfaces.active || !this.#gpuDisposalDone) return
    this.#surfaces.disposeAll()
    if (this.#surfaces.active) return
    this.#registerErrors.clear()
    this.#live = false
    this.#tasks.port1.close()
    this.#tasks.port2.close()
    const failures = this.#failures.concat(this.#surfaces.failures)
    if (failures.length)
      this.#rejectDispose?.(new AggregateError(failures, "Display service cleanup retained"))
    else this.#disposed?.()
  }
}

function classifyShmError(error: unknown): DisplayShmErrorCode {
  if (error instanceof DisplayShmError) return error.code
  if (error instanceof RangeError) {
    if (error.message === "Display pixel memory limit") return DisplayShmErrorCode.pixelMemoryLimit
    return DisplayShmErrorCode.invalidFrame
  }
  if (error instanceof Error && error.message.includes("unavailable")) {
    return DisplayShmErrorCode.surfaceUnavailable
  }
  return DisplayShmErrorCode.internal
}

// A suspended page may never deliver an animation frame.
const WORKER_CLEAR_FLUSH_TIMEOUT_MS = 1000

function flushWorkerPresentation(): Promise<number | undefined> {
  if (
    typeof globalThis.document !== "undefined" ||
    typeof globalThis.requestAnimationFrame !== "function"
  ) {
    return Promise.resolve(undefined)
  }
  return new Promise<number | undefined>((resolve) => {
    const deadline = performance.timeOrigin + performance.now() + WORKER_CLEAR_FLUSH_TIMEOUT_MS
    const finish = (until?: number) => {
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      resolve(until)
    }
    let frame = globalThis.requestAnimationFrame(() => {
      frame = globalThis.requestAnimationFrame(() => finish(deadline))
    })
    const timer = setTimeout(() => finish(), WORKER_CLEAR_FLUSH_TIMEOUT_MS)
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface DisplayServiceWorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent<DisplayServiceRequest | ServiceBootstrap>) => void) | null
}

/** Installs the display service message loop on a Worker global scope. */
export function installDisplayServiceWorker(
  host: DisplayServiceWorkerScope,
  options: Pick<DisplayServiceOptions, "root"> = {},
): void {
  let service: DisplayService | undefined
  host.onmessage = ({ data }) => {
    if (data.type === ServiceMessageType.bootstrap) {
      if (service) throw new Error("Duplicate display service bootstrap")
      const access = attachServiceAccess(data.readers)
      service = new DisplayService((message, transfer) => host.postMessage(message, transfer), {
        ...options,
        access,
      })
      return
    }
    if (!service) throw new Error("Display service request before bootstrap")
    service.receive(data)
  }
}
