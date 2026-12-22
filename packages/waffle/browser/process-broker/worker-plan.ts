import {
  moduleMemoryDeclarations,
  sharedMemoryModuleDeclaration,
  type SharedMemoryModuleDeclaration,
} from "../../memory/declarations.js"
import { WASM_MEMORY_NAME, WasiThreads, WasmImportModule } from "../../memory/wasm-format.js"
import type { BufferShape, GroupMemoryShape } from "../../memory/charges.js"
import {
  GroupPlan,
  type AttachHeadroom,
  type ProcessGuestPlan,
  type ProcessPlan,
  type Ticket,
} from "../../memory/reservations.js"
import { preview1Launch } from "../../programs/preview1.js"
import type { RuntimeWorkerRequest } from "../worker.js"
import type { WorkerLaunchOptions } from "./contracts.js"
import type { CompanionTransferResponder } from "./continuation/companion-transfer.js"
import type { InPlaceHandoff } from "./exec/in-place.js"
import type { SharedGuestImages } from "./image-records.js"
import type { PreloadedImage } from "./exec/preloaded-image.js"
import type { ReplacementReservation } from "../../proc/supervisor/helpers.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import { retainGraphicsControls } from "./graphics-launch.js"
import type {
  AdmittedLaunchReservation,
  IdleRoom,
  MainImageAdmissionGate,
  MainImageRequest,
} from "./sleep/admission.js"
import type { LaunchTransfer } from "./sleep/admission-reservation.js"
import {
  allocateImageControlBuffers,
  type ImageControlBuffers,
  type ThreadParkHold,
  type ThreadParkManager,
} from "./threads/park.js"
import {
  abandonSharedGuest,
  createSharedGuest,
  type SharedMemoryHost,
} from "./threads/shared-memory.js"

interface WorkerPlanOptions extends Pick<
  WorkerLaunchOptions,
  "memoryGroup" | "memories" | "graphics"
> {
  readonly request: { readonly module: WebAssembly.Module }
}

/** Source-image eligibility and handoff factory for single-threaded in-place `execve`. */
export interface InPlaceExecCandidate {
  readonly attachShapes: readonly BufferShape[]
  readonly companion?: MainCompanionPlan
  createHandoff(attachHeadroom: AttachHeadroom): InPlaceHandoff
}

type MainCompanion = WebAssembly.Module | CompanionTransferResponder

export interface MainCompanionPlan {
  readonly transferBytes: number
  reserve(park: ThreadParkHold): MainCompanion
}

export interface WorkerAdmission {
  /** The companion selected before exec commit, independent of subsequent cache eviction. */
  readonly companion?: MainCompanion
  readonly ticket: Ticket
  readonly buffers: ImageControlBuffers
  readonly sharedGuest: SharedGuestImages | undefined
  /** The Worker of an `exec`, which already has the program's private memory. */
  readonly preloaded?: PreloadedImage
  /** Pre-seal counted attach headroom consumed once inside `MainImageLauncher.attach()`. */
  readonly attachHeadroom?: AttachHeadroom
  /** Closure-owned 4-state handoff slot for an in-place single-threaded `execve`. */
  readonly inPlace?: InPlaceHandoff
}

/** An exec successor already owns its ticket, controls, and staged lane. */
const existingReservation: AdmittedLaunchReservation = {
  attach: (create) => create(),
  release() {},
}

/** A normal launch admits its image on demand. Exec can reserve the same plan before commit. */
export class WorkerAdmissions {
  private readonly reserved = new WeakMap<WorkerProcessTransport, WorkerAdmission>()
  private admissionGate?: MainImageAdmissionGate

  constructor(
    private readonly host: SharedMemoryHost,
    private readonly parks: ThreadParkManager,
    private readonly groupShape: () => GroupMemoryShape,
    private readonly idleRoom?: IdleRoom,
  ) {}

  /** The gate arrives with the page's sleep code. No launch reserves memory ahead before that. */
  open(Gate: typeof MainImageAdmissionGate): void {
    this.admissionGate ??= new Gate(this.host.reservations, { idleRoom: this.idleRoom })
  }

  get gate(): MainImageAdmissionGate {
    if (!this.admissionGate) throw new Error("Image admission has not loaded")
    return this.admissionGate
  }

  get active(): boolean {
    return this.admissionGate?.active ?? false
  }

  /** Whether `transport`'s next image already has its memory. */
  holds(transport: WorkerProcessTransport): boolean {
    return this.reserved.has(transport) || this.admissionGate?.forLaunch(transport) !== undefined
  }

  externalRelease(): void {
    this.admissionGate?.externalRelease()
  }

  dispose(): void {
    this.admissionGate?.dispose()
  }

  admitBeforeAttach(
    transport: WorkerProcessTransport,
    executable: string,
    request: MainImageRequest,
  ): Promise<AdmittedLaunchReservation> {
    if (this.reserved.has(transport)) return Promise.resolve(existingReservation)
    const plan = workerPlan(
      transport.pid,
      executable,
      request.module ? { request: { module: request.module } } : undefined,
      this.groupShape,
    )
    return this.gate.admitBeforeAttach(transport, plan, request)
  }

  releaseBeforeAttach(transport: WorkerProcessTransport): void {
    this.admissionGate?.forLaunch(transport)?.release()
  }

  /**
   * The charges come first, then the Worker that `preload` starts. A Worker that an earlier attempt
   * of the same `exec` started keeps its ticket. The lane's controls belong to this attempt.
   */
  reserve(
    transport: WorkerProcessTransport,
    executable: string,
    laneId: number,
    module: WebAssembly.Module,
    kept: PreloadedImage | undefined,
    preload: (ticket: Ticket) => PreloadedImage | undefined,
  ): ReplacementReservation {
    if (kept) {
      const buffers = allocateImageControlBuffers(this.parks, laneId, transport.pid)
      const { ticket } = kept
      this.reserved.set(transport, { ticket, buffers, sharedGuest: undefined, preloaded: kept })
      const release = () => {
        if (!this.reserved.delete(transport)) return
        this.releaseReservedBuffers(laneId, buffers, false)
        this.admissionGate?.externalRelease()
      }
      return { preloaded: kept, release }
    }
    const declaration = sharedMemoryModuleDeclaration(module)
    const admitted = this.admit(
      transport,
      executable,
      laneId,
      { request: { module } },
      declaration && createSharedGuest(this.host, transport, declaration),
    )
    const { ticket, sharedGuest } = admitted
    const preloaded = sharedGuest ? undefined : this.preload(admitted, laneId, preload)
    this.reserved.set(transport, { ...admitted, preloaded })
    return {
      preloaded,
      release: () => {
        if (!this.reserved.delete(transport)) return
        this.releaseReservedBuffers(laneId, admitted.buffers, false)
        if (preloaded) {
          this.admissionGate?.externalRelease()
          return
        }
        ticket.abort()
        if (!sharedGuest) return
        abandonSharedGuest(this.host, sharedGuest)
        return sharedGuest.retiring
      },
    }
  }

  /**
   * Reserves an in-place exec successor plan and its counted post-seal attach headroom without
   * creating a second Worker or any growable SABs pre-seal. On refusal (e.g. `ENOMEM`), releases
   * all pre-allocated buffers and re-stages the VFS park so the caller stays untouched.
   */
  reserveInPlace(
    transport: WorkerProcessTransport,
    executable: string,
    laneId: number,
    module: WebAssembly.Module,
    candidate: InPlaceExecCandidate,
  ): ReplacementReservation {
    const admitted = this.admit(transport, executable, laneId, { request: { module } }, undefined)
    const { ticket, buffers } = admitted
    let attachHeadroom: AttachHeadroom | undefined
    let inPlace: InPlaceHandoff | undefined
    let companion: MainCompanion | undefined
    try {
      attachHeadroom = this.host.reservations.reserveBuffers(candidate.attachShapes)
      companion = candidate.companion?.reserve(buffers.threadPark)
      inPlace = candidate.createHandoff(attachHeadroom)
    } catch (error) {
      attachHeadroom?.release()
      this.releaseReservedBuffers(laneId, buffers, true)
      ticket.abort()
      throw error
    }
    this.reserved.set(transport, { ...admitted, attachHeadroom, inPlace, companion })
    return {
      release: () => {
        if (this.reserved.delete(transport)) {
          this.releaseReservedBuffers(laneId, buffers, false)
          ticket.abort()
        }
        return inPlace.close()
      },
    }
  }

  private releaseReservedBuffers(
    laneId: number,
    buffers: ImageControlBuffers,
    restagePark: boolean,
  ): void {
    this.host.reservations.release("control", buffers.memory.buffer)
    this.host.reservations.release("control", buffers.claim.buffer)
    this.host.reservations.release("control", buffers.execCompletion)
    if (buffers.preAttachedVfs) {
      if (restagePark) this.parks.stageForLane(laneId, buffers.threadPark)
      return
    }
    buffers.threadPark.abortUnposted()
  }

  private preload(
    { ticket, buffers }: WorkerAdmission,
    laneId: number,
    start: (ticket: Ticket) => PreloadedImage | undefined,
  ): PreloadedImage | undefined {
    try {
      return start(ticket)
    } catch (error) {
      // The kernel already wakes this park. A retry must claim the same one.
      this.releaseReservedBuffers(laneId, buffers, true)
      ticket.abort()
      throw error
    }
  }

  forLaunch(
    transport: WorkerProcessTransport,
    executable: string,
    laneId: number,
    options: WorkerLaunchOptions,
    sharedMemory: SharedMemoryModuleDeclaration | undefined,
  ): WorkerAdmission {
    const reserved = this.reserved.get(transport)
    if (!reserved)
      return this.admit(
        transport,
        executable,
        laneId,
        options,
        sharedMemory && createSharedGuest(this.host, transport, sharedMemory),
      )
    if (options.graphics) retainGraphicsControls(reserved.ticket, options.graphics)
    return reserved
  }

  /** Whether `transport` already holds a preloaded exec Worker from `reserve()`. */
  hasPreloaded(transport: WorkerProcessTransport): boolean {
    return this.reserved.get(transport)?.preloaded !== undefined
  }

  /** Whether `transport` holds an in-place exec Worker handoff from `reserveInPlace()`. */
  hasInPlace(transport: WorkerProcessTransport): boolean {
    return this.reserved.get(transport)?.inPlace !== undefined
  }

  /** Returns the reserved in-place exec handoff for `transport`, if any. */
  inPlaceFor(transport: WorkerProcessTransport): InPlaceHandoff | undefined {
    return this.reserved.get(transport)?.inPlace
  }

  /** Drops in-place handoff metadata when late exposure falls back to a fresh Worker. */
  clearInPlace(transport: WorkerProcessTransport): void {
    const reserved = this.reserved.get(transport)
    if (!reserved?.inPlace) return
    this.reserved.set(transport, {
      ticket: reserved.ticket,
      buffers: reserved.buffers,
      sharedGuest: reserved.sharedGuest,
      companion: reserved.companion,
    })
  }

  /** Rollback owns the ticket until the launcher registers the child for cleanup. */
  claim(transport: WorkerProcessTransport): void {
    this.reserved.delete(transport)
  }

  admit(
    transport: WorkerProcessTransport,
    executable: string,
    laneId: number,
    options: WorkerPlanOptions,
    sharedGuest: SharedGuestImages | undefined,
  ): WorkerAdmission {
    const held = this.admissionGate?.forLaunch(transport)
    try {
      if (!held) return this.allocate(transport, executable, laneId, options, sharedGuest)
      return held.launch(options.request.module, (transfer) =>
        this.allocate(transport, executable, laneId, options, sharedGuest, transfer),
      )
    } catch (error) {
      if (sharedGuest) abandonSharedGuest(this.host, sharedGuest)
      throw error
    }
  }

  private allocate(
    transport: WorkerProcessTransport,
    executable: string,
    laneId: number,
    options: WorkerPlanOptions,
    sharedGuest: SharedGuestImages | undefined,
    transfer?: LaunchTransfer,
  ): WorkerAdmission {
    let ticket = transfer?.ticket
    let buffers: ImageControlBuffers | undefined
    try {
      if (ticket && (sharedGuest || options.memoryGroup || options.memories?.length))
        throw new Error("A private image reservation cannot admit additional memories")
      ticket ??= this.host.reservations.admit(
        workerPlan(transport.pid, executable, options, this.groupShape, sharedGuest),
        transfer,
      )
      if (options.graphics) retainGraphicsControls(ticket, options.graphics)
      buffers = allocateImageControlBuffers(this.parks, laneId, transport.pid)
      if (!transfer) return { ticket, sharedGuest, buffers }
      return {
        ticket,
        sharedGuest,
        buffers,
        attachHeadroom: transfer.attachHeadroom,
        companion: transfer.companion?.reserve(buffers.threadPark),
      }
    } catch (error) {
      if (buffers) this.releaseReservedBuffers(laneId, buffers, true)
      ticket?.abort()
      throw error
    }
  }
}

/**
 * The reservation plan for one Worker image: its guest memory (its process's shared backing alias
 * when threaded), its memory group, a connection and controls. `groupShape` sizes a new group.
 */
function workerPlan(
  pid: number,
  executable: string,
  options: WorkerPlanOptions | undefined,
  groupShape: () => GroupMemoryShape,
  shared?: SharedGuestImages,
): ProcessPlan {
  const guest: ProcessGuestPlan = shared
    ? { kind: "shared-alias", alias: shared.alias, owner: shared.backing.owner }
    : workerGuestPlan(options)
  return {
    pid,
    executable,
    guest,
    group: options ? workerGroupPlan(options, groupShape) : GroupPlan.NONE,
    connection: true,
    controls: true,
  }
}

function workerGuestPlan(options: WorkerPlanOptions | undefined): ProcessGuestPlan {
  // The supervisor resolves ordinary spawns after attaching their VFS context. Reserve the
  // control grant now, then charge the actual declarations once at synchronous launch.
  if (!options) return { kind: "declared", memories: [] }
  const memories = moduleMemoryDeclarations(options.request.module)
  if (options.memoryGroup) return { kind: "declared", memories: options.memories ?? [] }
  if (memories) return { kind: "declared", memories: memories.concat(options.memories ?? []) }
  return { kind: "undeclared" }
}

function workerGroupPlan(
  options: WorkerPlanOptions,
  groupShape: () => GroupMemoryShape,
): ProcessPlan["group"] {
  if (options.memoryGroup !== "new") return options.memoryGroup ? GroupPlan.JOIN : GroupPlan.NONE
  return { create: groupShape() }
}

/**
 * The shared memory a launch's module declares, for an image Waffle gives one. Refuses a module
 * whose threads or shared memory its launch cannot serve.
 */
export function validateSharedMemoryLaunch<T extends RuntimeWorkerRequest>(
  options: WorkerLaunchOptions<T>,
): ReturnType<typeof sharedMemoryModuleDeclaration> {
  const sharedMemory = sharedMemoryModuleDeclaration(options.request.module)
  if (sharedMemory && options.memoryGroup) {
    throw new Error("A shared-memory guest takes no memory group")
  }
  if (
    sharedMemory &&
    !sharedMemory.threaded &&
    options[preview1Launch] !== true &&
    "sharedMemory" in options.request &&
    options.request.sharedMemory !== undefined
  ) {
    return undefined
  }
  if (sharedMemory) return sharedMemory
  const moduleImports = WebAssembly.Module.imports(options.request.module)
  if (
    moduleImports.some(
      (entry) => entry.module === WasiThreads.Module && entry.name === WasiThreads.Spawn,
    )
  ) {
    throw new Error("Threaded Preview 1 requires validated source bytes")
  }
  if (
    options[preview1Launch] === true &&
    !options.memoryGroup &&
    moduleImports.some(
      (entry) =>
        entry.kind === "memory" &&
        entry.module === WasmImportModule.Env &&
        entry.name === WASM_MEMORY_NAME,
    )
  ) {
    throw new Error("Shared-memory Preview 1 requires validated source bytes")
  }
  return undefined
}
