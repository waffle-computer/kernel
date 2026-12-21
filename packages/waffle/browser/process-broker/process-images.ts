import { ThreadParkManager } from "./threads/park.js"
import type { ContextKey } from "../../vfs/types.js"
import { isMainSpareEligible, MainImageLauncher, type MainImage } from "./threads/main-launch.js"
import { isWorkerQuotaError, QUOTA_EXCEEDED_ERROR } from "./workers/spare-worker.js"
import { AttachmentName, type DetachWitness } from "./threads/attachments.js"
import type { RestoreRegistration } from "../../proc/owner/service-messages.js"
import type { RestoreLaunch, RestoringWorker } from "./continuation/launch.js"
import {
  findRestoreParent,
  prepareRestoreImage,
  retireContinuationParents as retirePreparedContinuationParents,
  type RestoreImageHost,
} from "./threads/restore-image.js"
import { UnprovenWorkers } from "./workers/worker-observation.js"
import type { ExecCaller, ReplacementAdmission } from "../../proc/table.js"
import { commandRootBuffers, commandRootReleased } from "../command-owner.js"
import { checkGuestImage } from "./guest-admission.js"
import { filesystemIdentity } from "./descriptor-transport.js"
import { HeldLanes } from "./retirement/held-lanes.js"
import { HeldLifetimes } from "./retirement/held-lifetimes.js"
import { inheritedPipes, type PipeReturns } from "./pipes/returns.js"
import { KernelMappedPipes, MappedDirectories } from "./mapped-directories.js"
import { joinStarted, type StartedPart } from "../../proc/supervisor/join-started.js"
import {
  canConfirmImageExit,
  confirmClaimantCrash,
  replacedCleanupFailed,
  deferCompletion,
  reportImageExit,
} from "./retirement/image-completion.js"
import { requireGroupPlan } from "../../link/issuance.js"
import {
  commandImageGraphics,
  hasCommandImageGraphics,
  laneImage,
  rememberOriginalGraphicsGrant,
} from "./graphics-launch.js"
import type { GraphicsGrant } from "../display/protocol.js"
import { bytes } from "../../memory/reservations.js"
import { ExecReservations } from "./exec/reservations.js"
import {
  exposeMainWorkerCharges,
  InPlaceHandoffState,
  type InPlaceHandoff,
} from "./exec/in-place.js"
import {
  planInPlaceExec,
  recordMainControlBytes,
  runInPlaceStopReplacing,
  type InPlacePlanHost,
  type InPlaceStopHost,
} from "./threads/in-place-stop.js"
import {
  abortMainChildStartup,
  detachMainAttachments,
  retireReplacedMainContext,
  runMainPhysicalStop,
  settleMainUnmapping,
  stopFormerMainImage,
  stopMainNativeResources,
  stopMainUnproven,
  type MainStopHost,
} from "./threads/main-stop.js"
import { validateSharedMemoryLaunch, WorkerAdmissions } from "./worker-plan.js"
import type { NetworkEgress } from "../net/outbound.js"
import { ProcessEgress } from "./network-egress.js"
import { SocketLaneManager, type LaneProcess } from "./socket-lanes.js"
import {
  moduleMemoryDeclarations,
  type SharedMemoryModuleDeclaration,
} from "../../memory/declarations.js"
import type { ThreadLaunchPayload } from "../../proc/owner/thread-spawns.ts"
import type { ThreadLaunchHost } from "./threads/launch.js"
import {
  reserveSharedFork,
  bindSharedGuest,
  type SharedMemoryHost,
} from "./threads/shared-memory.js"
import { PageThreads } from "./threads/component.js"
import {
  type SenderAdmission,
  senderRevoked,
  type ChildExecAccessState,
} from "./sender-admission.js"
import type { TerminalOutputs } from "./terminal-outputs.js"
import type { CommandScopes } from "./command-scopes.js"
import type { RootDirectories } from "./root-directories.js"
import type { ReadyWorkerPool } from "./worker-pool.js"
import {
  observeStart,
  processStartRecord,
  startSnapshot,
  type ProcessStartRecord,
  type ProcessStartState,
} from "../process-start.js"
import { type RuntimeHostIdentity } from "../process-context.js"
import {
  directoryAdmissionVersion,
  directoryReaperPid,
  settlePendingDirectoryDiagnostic,
  commitDirectoryAdmission,
  isCollectedProcess,
} from "../../proc/directory.js"
import { mayHoldPendingSignal } from "../../proc/signals.js"
import { NO_THREAD_SIGNAL, parkLaneThreadSignal } from "../../core/control/park-lane.js"
import { WORKER_PROCESS_MESSAGE } from "../../proc/owner/worker-transport.js"
import { epochAdmits, MAIN_THREAD_ID } from "../../proc/directory/arbiter.js"
import {
  MAIN_THREAD,
  revokeMainAttachments,
  revokeMainAttachmentsNow,
} from "./threads/main-revocation.js"
import type { ImageHost, ImageLaunch, RuntimeChild, ThreadImageRecord } from "./image-records.js"
import { ThreadWorkerState } from "./threads/worker-record.js"
import {
  type VfsIdentity as FilesystemIdentity,
  isVfsIdentityRevoked as isRevoked,
  waitForVfsQuiescence,
} from "../../vfs/runtime-bridge.js"

import {
  type ProcessContext,
  type ProcessExit,
  type ProcessHandle,
  ProcessErrno,
  ProcessError,
} from "../../proc/types.js"
import { publishSelected, readOutcome, startStatus } from "../../proc/outcome.js"
import { ProcOperation } from "../../proc/owner/proc-operation.js"
import type { WorkerProcessBroker } from "../../proc/worker-broker.js"
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js"
import type { RuntimeWorkerRequest, RuntimeWorkerMessage } from "../worker.js"
import { launchRoom, preview1Launch } from "../../programs/preview1.js"
import { idleRoom } from "./threads/memory-room.js"
import type { OperationOwner } from "../operations/owner.js"
import type { OperationDiagnostics } from "../operations/types.js"
import type { GuestOperationBinding } from "../operations/protocol.js"

import {
  type NativeReturnFollowers,
  observationKey,
  ownedAdapterHandle,
  type NativeStopHandle,
} from "./native-consumers.js"
import type {
  BrowserProcessBrokerOptions,
  ProcessController,
  StagedSuccessor,
  WorkerLaunchOptions,
  WorkerMemoryObservation,
} from "./contracts.js"
import { WorkerMessageType } from "../worker/message-types.js"
import { ExecutionKind, type ResolvedExecutable } from "../../proc/registry.js"
import { ImagePhase } from "../../proc/table.js"
import { GroupIntent } from "./group-membership.js"

/** Owns each incarnation from local acquisition through its exact physical stop. */
export class ProcessImages {
  private readonly children = new Map<number, RuntimeChild>()
  private readonly admissions: WorkerAdmissions
  private readonly main: MainImageLauncher
  readonly execs: ExecReservations
  readonly unproven = new UnprovenWorkers()
  readonly #imageStops = new Map<number, Promise<void>>()
  readonly #pendingInPlace = new Map<number, InPlaceHandoff>()
  readonly #activeHandoffs = new Set<InPlaceHandoff>()
  readonly #threads = new PageThreads(
    () => this.threadLaunchHost(),
    (ticket, error) => {
      this.host.threadFailed(ticket)
      this.host.report(error)
    },
  )
  #operations?: OperationOwner
  #operationsUnavailable = false

  readonly socketLanes: SocketLaneManager
  readonly threadParks: ThreadParkManager
  readonly egress: ProcessEgress

  constructor(
    private readonly options: Pick<
      BrowserProcessBrokerOptions,
      | "table"
      | "filesystem"
      | "registry"
      | "reservations"
      | "memoryGroups"
      | "notificationWorker"
      | "preview1Worker"
      | "observeOperations"
      | "processesPrivate"
      | "canSpeculateMain"
      | "activateSocketRouter"
      | "currentSocketRouter"
    >,
    private readonly owners: {
      readonly transport: WorkerProcessBroker
      readonly workers: ReadyWorkerPool
      readonly pipes: WorkerPipeBroker
      readonly pipeReturns: PipeReturns
      readonly rootDirectories: RootDirectories
      readonly sharedGuests: SharedMemoryHost
      readonly terminalOutputs: TerminalOutputs
      readonly admission: SenderAdmission
      readonly commands: CommandScopes
      readonly signals: { registerPark(pid: number, park: Int32Array): () => void }
      readonly hostIdentity: RuntimeHostIdentity | null
      readonly bootEpochNs: bigint
    },
    private readonly host: ImageHost,
  ) {
    const isPrivate = () => options.processesPrivate?.() ?? true
    this.#lifetimes = new HeldLifetimes(options.reservations, isPrivate)
    this.threadParks = new ThreadParkManager(options.reservations, isPrivate)
    this.admissions = new WorkerAdmissions(this.owners.sharedGuests, this.threadParks, () =>
      options.reservations.sizing.groupShape(options.memoryGroups?.maximumPages),
    )
    this.execs = new ExecReservations(this.admissions, options, owners, host, {
      plan: (pid, resolved, transport) => this.planInPlaceExec(pid, resolved, transport),
    })
    this.egress = new ProcessEgress(options.table)
    this.main = new MainImageLauncher(options, owners, host, this, {
      mapped: (child) => {
        this.admissions.claim(child.transport)
        this.#directories.mapped(child.identity.directory, child.directoryToken)
        const { rootPid, pid } = child.identity
        const inherited = inheritedPipes(child.transport.resources)
        this.owners.pipeReturns.imageMapped(rootPid, child.directoryToken, pid, inherited)
        this.#lifetimes.workerMapped(child.transport.lifetime)
      },
      attached: (context) => this.#workerLanes.add(context),
      launched: (pid) => this.#imageStops.delete(pid),
      quiesce: (child) => this.quiesceChild(child),
      settlePorts: (child) => this.settlePorts(child),
    })
    this.socketLanes = new SocketLaneManager({
      reservations: options.reservations,
      activateSocketRouter: options.activateSocketRouter,
      currentSocketRouter: options.currentSocketRouter,
      suspended: () => host.suspended(),
      report: (error) => host.report(error),
    })
  }

  /** The outbound record and image identity each socket lane of image `generation` serves. */
  laneProcess(pid: number, generation: number, graphics: GraphicsGrant | undefined): LaneProcess {
    return { egress: this.egress.of(pid), image: laneImage(generation, graphics) }
  }

  /** Transports `handOut` gave away: a lane attached to one later has left the runtime too. */
  readonly #handedOut = new WeakSet<WorkerProcessTransport>()

  /** `pid`'s admitted transport, handed out: its lanes, and an exec successor's, stay charged. */
  handOut(pid: number): WorkerProcessTransport | undefined {
    const transport = this.owners.transport.get(pid)
    if (!transport) return undefined
    this.#handedOut.add(transport)
    this.#lifetimes.expose(transport.lifetime)
    this.threadParks.exposePid(pid)
    const lanes = (transport.data as { filesystem?: { contextKey: ContextKey } } | undefined)
      ?.filesystem
    if (lanes) this.options.filesystem.exposeProcess?.(lanes.contextKey)
    this.evictIneligibleHandoffs()
    return transport
  }

  /** True once `transportFor` handed `transport` out. */
  handedOut(transport: WorkerProcessTransport): boolean {
    return this.#handedOut.has(transport)
  }

  readonly #workerLanes = new Set<ContextKey>()

  readonly #heldLanes = new HeldLanes(
    (pid) =>
      (
        this.owners.transport.get(pid)?.data as
          | { filesystem?: { contextKey: ContextKey } }
          | undefined
      )?.filesystem?.contextKey,
    (identity, unmapped) => {
      this.#workerLanes.delete(identity.contextKey)
      this.options.filesystem.releaseLanes?.(identity, unmapped)
    },
  )

  /** Every Worker that held a process's lanes stopped; see `HeldLanes`. */
  lanesStopped(
    pid: number,
    identity: Pick<FilesystemIdentity, "contextKey">,
    unmapped: boolean,
  ): void {
    this.#heldLanes.stopped(pid, identity, unmapped)
  }

  /**
   * Undo a refused child's attach. A lane its admitted transport still serves may be handed out
   * through `transportFor`, so it never joins the spare pool: it returns once that transport goes.
   */
  async rollbackSpawn(pid: number, staged: StagedSuccessor): Promise<void> {
    this.threadParks.forgetStagedLane(staged.identity.laneId)
    const served = this.#heldLanes.serves(pid, staged.identity)
    await staged.rollback(!served)
    if (served) this.lanesStopped(pid, staged.identity, true)
  }

  readonly #directories = new MappedDirectories()
  /** The pipes the fs kernel maps, counted as mappers of their roots' directories. */
  readonly kernelPipes = new KernelMappedPipes(
    this.#directories,
    (rootPid) => {
      const root = this.owners.rootDirectories.transportFor(rootPid)
      return root && workerProcessDirectoryId(root)
    },
    (rootPid) => this.owners.rootDirectories.registryFor(rootPid),
  )
  readonly #lifetimes: HeldLifetimes

  /**
   * The fs kernel maps root `transport`'s process directory for `/proc`: one more mapper of it,
   * until the drop the returned function is given settles, so a command root's refund waits for
   * the kernel too. A drop that never settles keeps the directory charged.
   */
  kernelMapsDirectory(transport: WorkerProcessTransport): (dropped: Promise<void>) => void {
    const directory = workerProcessDirectoryId(transport)
    const token = {}
    this.#directories.mapped(directory, token)
    return (dropped) => {
      void dropped.then(() => this.#directories.stopped(directory, token, true))
    }
  }

  allocateLifetime(directory: SharedArrayBuffer, pid: number): SharedArrayBuffer {
    return this.#lifetimes.allocate(directory, pid)
  }

  releaseLifetime(lifetime: SharedArrayBuffer): void {
    this.#lifetimes.releaseUnused(lifetime)
  }

  /**
   * A retired root. A command root's process directory, exec transfer buffer and pipe registry:
   * `runtime.run` minted them, so they return once the process owner dropped the root, every
   * image of its tree physically stopped, run-command let go of it, and no embedder code could
   * have reached them. Until then only weak references wait here, so a proof that never comes
   * leaves them to receipts.
   */
  rootRetired(pid: number, command: boolean, ownerDropped: Promise<boolean>): void {
    const root = this.owners.rootDirectories.transportFor(pid)
    if (!root) return
    if (!command) {
      this.#directories.forget(workerProcessDirectoryId(root))
      return
    }
    const held = Array.from(commandRootBuffers(root), ({ label, buffer }) =>
      this.options.reservations.charge(label, buffer),
    )
    const unmapped = this.#directories.unmapped(workerProcessDirectoryId(root))
    void Promise.all([ownerDropped, unmapped, commandRootReleased(root)]).then(
      ([dropped, stopped]) => {
        if (!dropped || !stopped || !this.options.processesPrivate?.()) return
        for (const charge of held) charge?.release()
      },
    )
  }

  /** Embedder code may reach `root`'s buffers: they keep their charges until their receipts. */
  exposeCommandRoot(root: WorkerProcessTransport): void {
    this.#lifetimes.exposeAll()
    this.exposeAllThreadParks()
    for (const { buffer } of commandRootBuffers(root)) this.options.reservations.expose(buffer)
  }

  /** Upgrade all live and future per-Worker park holds and deferred controls to externally exposed. */
  exposeAllThreadParks(): void {
    this.threadParks.exposeAll()
    this.owners.terminalOutputs.exposeAll()
    for (const child of this.children.values()) {
      child.outputCharge?.expose()
      child.notificationHold?.expose()
      exposeMainWorkerCharges(child.workerRecord)
    }
    for (const handoff of Array.from(this.#activeHandoffs)) {
      handoff.expose()
      void handoff.evictForExposure()
    }
    for (const handoff of Array.from(this.#pendingInPlace.values())) {
      void handoff.evictForExposure()
    }
  }

  /** Evicts any held or pending in-place exec handoff whose eligibility was revoked by exposure. */
  evictIneligibleHandoffs(): void {
    for (const handoff of Array.from(this.#activeHandoffs)) {
      if (!handoff.canReuse()) void handoff.evictForExposure()
    }
    for (const handoff of Array.from(this.#pendingInPlace.values())) {
      if (!handoff.canReuse()) void handoff.evictForExposure()
    }
  }

  /** Resolve the root directory transport owning a live child with filesystem context `contextKey`. */
  rootTransportForContextKey(contextKey: ContextKey): WorkerProcessTransport | undefined {
    const rootPid = this.rootPidForContextKey(contextKey)
    return rootPid === undefined ? undefined : this.owners.rootDirectories.transportFor(rootPid)
  }

  /** The root of the live child with filesystem context `contextKey`. */
  rootPidForContextKey(contextKey: ContextKey): number | undefined {
    for (const child of this.children.values()) {
      if (child.filesystem.contextKey === contextKey) return child.identity.rootPid
    }
    return undefined
  }

  /** `pid`'s admitted transport was replaced or dropped. */
  transportChanged(pid: number): void {
    this.#heldLanes.transportChanged(pid)
    this.#lifetimes.transportChanged(pid, this.owners.transport.get(pid)?.lifetime)
  }

  /**
   * A page-hosted process's filesystem fence. No Worker of this runtime holds its lanes: once
   * the kernel let go of them, they return. An embedder's lanes are exposed and wait for receipts.
   */
  pageFilesystemFence(
    pid: number,
    controller: ProcessController | undefined,
  ): Promise<void> | undefined {
    const transport = this.owners.transport.get(pid)
    if (!transport) return
    const filesystem = filesystemIdentity(transport)
    // An adapter acknowledgement covers only its own identity, not another transport.
    if (controller?.filesystem && filesystem.sections === controller.filesystem.sections) return
    // A Worker-owned lane is released only by that Worker's own exit proof, even after exec
    // replacement removed the outgoing child entry from `this.children`.
    if (this.#workerLanes.has(filesystem.contextKey))
      return this.options.filesystem.quiesce(filesystem)
    const stopped = () => this.lanesStopped(pid, filesystem, true)
    return this.options.filesystem.quiesce(filesystem).then(stopped)
  }

  has(pid: number): boolean {
    return this.children.has(pid)
  }
  ownerImageKey(pid: number): number | undefined {
    return this.children.get(pid)?.ownerImage
  }

  /** A spawn's executable as the parent image's launch names it. */
  executableName(parentPid: number, executable: string): string {
    const name = this.children.get(parentPid)?.executableName
    return name ? name(executable) : executable
  }

  get size(): number {
    return this.children.size
  }

  pids(): IterableIterator<number> {
    return this.children.keys()
  }

  rootPids(): Iterable<number> {
    return Array.from(this.children.values(), (child) => child.identity.rootPid)
  }

  controller(pid: number): ProcessController | undefined {
    return this.children.get(pid)?.controller
  }

  capturedControllerStop(pid: number): (() => void | Promise<void>) | undefined {
    return this.children.get(pid)?.capturedControllerStop
  }

  controllerNativeStop(pid: number): NativeStopHandle | undefined {
    return this.children.get(pid)?.controllerNativeStop
  }

  controllerNativeReturn(pid: number): NativeReturnFollowers | undefined {
    return this.children.get(pid)?.controllerNativeReturn
  }

  registerController(
    pid: number,
    controller: ProcessController,
    revoke: () => void,
    capturedStop: (() => void | Promise<void>) | undefined,
  ): boolean {
    const child = this.children.get(pid)
    if (!child) return false
    child.revokeController = revoke
    child.controller = controller
    child.capturedControllerStop = capturedStop
    return true
  }

  bindControllerStop(
    pid: number,
    returned: NativeReturnFollowers,
    captured: NativeStopHandle,
  ): void {
    const child = this.children.get(pid)
    if (!child) throw new Error("Controller image disappeared during capture")
    child.controllerNativeReturn = returned
    child.controllerNativeStop = captured
  }

  revokeController(pid: number): boolean {
    const child = this.children.get(pid)
    if (!child) return false
    child.revokeController?.()
    return true
  }

  childExecAccessState(pid: number, generation: number): ChildExecAccessState | undefined {
    const child = this.children.get(pid)
    if (!child) return undefined
    return {
      active:
        child.generation === generation &&
        this.currentChild(child) &&
        !this.host.suspended() &&
        !isRevoked(child.filesystem) &&
        this.options.table.get(pid)?.image.phase === ImagePhase.CURRENT,
      hostPrograms: child.transport.hostPrograms,
      filesystemContextKey: child.filesystem.contextKey,
    }
  }

  /**
   * The broker releases this image's port peers next: suspension, signal delivery and child exit
   * revoke its filesystem right after this. See settlePorts.
   */
  releasePorts(pid: number): void {
    const child = this.children.get(pid)
    if (child) this.settlePorts(child)
    this.disposeNotifications(child)
  }

  acknowledged(pid: number): boolean | undefined {
    return this.children.get(pid)?.acknowledged
  }

  canConfirmExit(pid: number): boolean | undefined {
    const child = this.children.get(pid)
    if (!child) return
    return canConfirmImageExit(child)
  }

  generation(pid: number): number | undefined {
    return this.children.get(pid)?.generation
  }

  acceptAdapter(pid: number, generation: number, handle: ProcessHandle): ProcessHandle | undefined {
    const child = this.children.get(pid)
    if (child?.generation !== generation) return
    return (child.adapter = ownedAdapterHandle(handle))
  }

  ownsOperation(pid: number, generation: number, tid: number, captureId: number): boolean {
    const child = this.children.get(pid)
    if (child?.generation !== generation) return false
    if (tid === MAIN_THREAD_ID) return child.operationCapture === captureId
    return child.sharedGuest?.threads.get(tid)?.operationCapture === captureId
  }

  observedStart(record: ProcessStartRecord): boolean {
    return this.children.get(record.pid)?.start === record
  }

  groupAcquisition(pid: number, key: string): boolean | undefined {
    const child = this.children.get(pid)
    if (!child || observationKey(child.transport) !== key || !this.currentChild(child)) return
    return Boolean(child.launch.pending?.acquiring)
  }

  groupIntent(pid: number): GroupIntent | undefined {
    const child = this.children.get(pid)
    if (child?.launch.pending) return GroupIntent.PENDING
    if (child && this.currentChild(child) && !child.failed) return GroupIntent.CURRENT
  }

  quiesceFinal(pid: number): void | Promise<void> {
    const child = this.children.get(pid)
    if (!child || child.finalQuiet) return
    return (child.finalFence ??= Promise.resolve(this.imageFence(child))
      .then(() => (child.replacing ? this.quiesceChild(child) : undefined))
      .then(() => this.owners.commands.joinExec(child.transport))
      .then(() => {
        this.host.collect(pid)
        child.finalQuiet = true
      }))
  }

  filesystemFence(pid: number): void | Promise<void> {
    const child = this.children.get(pid)
    if (child) return this.quiesceChild(child)
  }

  fences(): Promise<void>[] {
    return Array.from(
      this.children.values(),
      (child) => child.finalFence ?? child.fence ?? Promise.resolve(),
    )
  }

  stopFor(pid: number): Promise<void> | undefined {
    const child = this.children.get(pid)
    return child && this.stop(child)
  }

  async stopReplacing(pid: number, generation: number, signal: AbortSignal): Promise<void> {
    const child = this.children.get(pid)
    if (!child || child.generation !== generation)
      throw new Error("replacement lost its image owner")
    const handoff = this.#pendingInPlace.get(pid)
    const successor = this.owners.transport.execSuccessor(pid)
    if (
      handoff &&
      handoff.sourceGeneration === generation &&
      handoff.state === InPlaceHandoffState.EMPTY &&
      successor !== undefined &&
      handoff.canReuse() &&
      this.canReuseInPlace(child.transport, successor)
    ) {
      await runInPlaceStopReplacing(this.inPlaceStopHost(), child, handoff, signal)
      return
    }
    if (handoff && handoff.sourceGeneration === generation) {
      void handoff.close()
      if (successor) this.admissions.clearInPlace(successor)
    }
    await this.stopPhysical(child, true)
    await retireReplacedMainContext(
      { filesystem: this.options.filesystem },
      child,
      () => this.owners.transport.execSuccessor(pid),
      signal,
    )
  }

  private inPlaceStopHost(): InPlaceStopHost {
    return {
      filesystem: this.options.filesystem,
      transport: this.owners.transport,
      pipeReturns: this.owners.pipeReturns,
      directories: this.#directories,
      lifetimes: this.#lifetimes,
      terminalOutputs: this.owners.terminalOutputs,
      host: this.host,
      children: this.children,
      imageStops: this.#imageStops,
      lanesStopped: (pid, identity, proven) => this.lanesStopped(pid, identity, proven),
      imageFence: (child) => this.imageFence(child),
      disposeNetwork: (child) => this.disposeNetwork(child),
      stopNotifications: (child, errors) => this.stopNotifications(child, errors),
      runStopPhysical: (child, replacing) => this.runStopPhysical(child, replacing),
      processesPrivate: () => this.options.processesPrivate?.() !== false,
      clearInPlace: (successor) => this.admissions.clearInPlace(successor),
    }
  }

  private mainStopHost(): MainStopHost {
    return {
      filesystem: this.options.filesystem,
      pipeReturns: this.owners.pipeReturns,
      directories: this.#directories,
      lifetimes: this.#lifetimes,
      terminalOutputs: this.owners.terminalOutputs,
      sharedGuests: this.owners.sharedGuests,
      unproven: this.unproven,
      threads: this.#threads,
      host: this.host,
      children: this.children,
      imageFence: (child) => this.imageFence(child),
      disposeNetwork: (child) => this.disposeNetwork(child),
      stopNotifications: (child, errors) => this.stopNotifications(child, errors),
    }
  }

  private canReuseInPlace(
    source: WorkerProcessTransport,
    successor: WorkerProcessTransport,
  ): boolean {
    if (this.options.processesPrivate?.() === false) return false
    if (this.options.canSpeculateMain?.() === false) return false
    if (!this.owners.workers.speculatesMain) return false
    if (this.handedOut(source) || this.handedOut(successor)) return false
    return true
  }

  private planInPlaceExec(
    pid: number,
    resolved: ResolvedExecutable,
    transport: WorkerProcessTransport,
  ) {
    const planHost: InPlacePlanHost = {
      filesystem: this.options.filesystem,
      table: this.options.table,
      reservations: this.options.reservations,
      preview1Worker: this.options.preview1Worker,
      socketLanes: this.socketLanes,
      terminalOutputs: this.owners.terminalOutputs,
      children: this.children,
      pendingInPlace: this.#pendingInPlace,
      activeHandoffs: this.#activeHandoffs,
      currentChild: (child) => this.currentChild(child),
      processesPrivate: () => this.options.processesPrivate?.() !== false,
      canReuseInPlace: (source, successor) => this.canReuseInPlace(source, successor),
    }
    return planInPlaceExec(planHost, pid, resolved, transport)
  }

  pendingStop(pid: number): Promise<void> | undefined {
    return this.#imageStops.get(pid)
  }

  forgetStop(pid: number): void {
    this.#imageStops.delete(pid)
  }

  stops(): IterableIterator<number> {
    return this.#imageStops.keys()
  }

  stopAll(): Promise<void>[] {
    this.#threads.dispose()
    const disposed = new Error("Process broker is disposed")
    for (const child of this.children.values()) child.execUnwind?.fail(disposed)
    const childStops = Array.from(this.children.values(), (child) =>
      Promise.resolve().then(() => this.stop(child)),
    )
    const handoffStops = Array.from(this.#activeHandoffs, (handoff) =>
      Promise.resolve().then(() => handoff.close()),
    )
    return childStops.concat(handoffStops)
  }

  wake(): void {
    this.threadParks.wakeAll()
    for (const child of this.children.values()) {
      child.controller?.wake?.()
      child.wake?.()
    }
  }

  private captureOperations(
    child: RuntimeChild,
    options: WorkerLaunchOptions,
    operations: OperationOwner | undefined,
  ): GuestOperationBinding | undefined {
    if (!operations || options.memoryGroup || options.memories?.length) return
    const memories = moduleMemoryDeclarations(options.request.module)
    // A threaded process's images map its one shared memory, and each gets its own row.
    if (!child.sharedGuest && (memories?.length !== 1 || memories[0]?.kind !== "private")) return
    try {
      const binding = operations.enroll(child.identity.pid, child.generation, MAIN_THREAD_ID)
      if (binding) child.operationCapture = binding.captureId
      return binding
    } catch {
      return
    }
  }
  /** Includes pending/failed physical cleanup. Each result is a fresh, authority-free snapshot. */
  workerMemory(): readonly WorkerMemoryObservation[] {
    return this.unproven.observe(this.children.values())
  }
  /**
   * The start step each live launch reached, with page timestamps: a hung start names its
   * stuck step. Fresh authority-free snapshots; see docs/process-observation.md, "Start states".
   */
  startStates(): ProcessStartState[] {
    const states: ProcessStartState[] = []
    for (const child of this.children.values()) {
      if (child.workerImage?.guestEnded || child.failed || child.stopped) continue
      observeStart(child.start, child.memory, child.context.outcome)
      states.push(startSnapshot(child.start))
    }
    return states
  }
  async prepareOperationDiagnostics(): Promise<void> {
    try {
      const { OperationOwner } = await import("../operations/owner.js")
      this.#operations = new OperationOwner(
        (length) =>
          this.options.reservations.buffer("control", {
            kind: "fixed-buffer",
            length: bytes(length),
          }),
        ({ pid, generation, tid, captureId }) =>
          this.ownsOperation(pid, generation, tid, captureId),
      )
    } catch {
      this.#operationsUnavailable = true
    }
  }

  operationDiagnostics(): OperationDiagnostics {
    if (!this.options.observeOperations) return { status: "disabled" }
    try {
      return (
        this.#operations?.snapshot() ?? {
          status: this.#operationsUnavailable ? "unavailable" : "empty",
        }
      )
    } catch {
      return { status: "unavailable" }
    }
  }

  private preClearSpareForCommandGraphics(
    context: ProcessContext,
    options: WorkerLaunchOptions,
  ): void {
    if (options.graphics || options[preview1Launch] !== true) return
    if (!hasCommandImageGraphics(context, this.options.table, this.owners.commands)) return
    if (!this.owners.workers.hasReclaimableMainSpare()) return
    const room = this.owners.workers.evictAndSettleMainSpareRoom()
    if (!room) return
    const error = new DOMException("Waiting for spare Worker slot", QUOTA_EXCEEDED_ERROR)
    launchRoom.set(error, room)
    throw error
  }

  launchWorker<T extends RuntimeWorkerRequest>(
    context: ProcessContext,
    options: WorkerLaunchOptions<T>,
  ): ProcessHandle {
    let graphics: GraphicsGrant | undefined
    const owner = options.network
    let released = false
    const network = owner && {
      connection: owner.connection,
      dispose() {
        if (released) return
        released = true
        owner.dispose()
      },
    }
    try {
      this.preClearSpareForCommandGraphics(context, options)
      const graphicsOwner =
        options.graphics ??
        (options[preview1Launch]
          ? commandImageGraphics(context, this.options.table, this.owners.commands)
          : undefined)
      let graphicsReleased = false
      graphics = graphicsOwner && {
        connection: graphicsOwner.connection,
        dispose() {
          if (graphicsReleased) return
          graphicsReleased = true
          graphicsOwner.dispose()
        },
        retired: () => graphicsOwner.retired(),
      }
      if (graphics && graphicsOwner) rememberOriginalGraphicsGrant(graphics, graphicsOwner)
      checkGuestImage(this.options.table, context.pid, context.generation)
      const egress = this.egress.prepare(context.pid, options.networkEgress)
      if (options.memoryGroup)
        requireGroupPlan(
          options.request.module,
          "linkPlan" in options.request ? options.request.linkPlan : undefined,
        )
      if (readOutcome(context.outcome))
        throw new ProcessError(ProcessErrno.SRCH, "process exited before worker admission")
      const sharedMemory = validateSharedMemoryLaunch(options)
      return this.launchOwnedWorker(
        context,
        { ...options, network, graphics },
        options[preview1Launch] === true ? this.#operations : undefined,
        egress,
        sharedMemory,
      )
    } catch (error) {
      if (
        !this.children.has(context.pid) &&
        context.execution?.kind !== ExecutionKind.HOST &&
        this.options.table.get(context.pid)?.image.execution?.kind !== ExecutionKind.HOST &&
        typeof error === "object" &&
        error !== null
      ) {
        // The first try gave up the grant of an image with graphics, so there is no second one.
        const room =
          launchRoom.get(error) ??
          (options[preview1Launch] && !graphics && idleRoom(error, this.owners.workers))
        if (room) {
          launchRoom.set(
            error,
            room.catch((stopError: unknown) => {
              if (typeof stopError === "object" && stopError !== null) {
                this.host.neverConstructed(stopError, context.pid)
              }
              throw stopError
            }),
          )
        }
        this.host.neverConstructed(error, context.pid)
      }
      try {
        graphics?.dispose()
      } catch (cleanup) {
        this.host.report(cleanup)
      }
      try {
        network?.dispose()
      } catch (cleanup) {
        this.host.report(cleanup)
      }
      throw error
    }
  }

  private prepareLaunchSlot<T extends RuntimeWorkerRequest>(
    transport: WorkerProcessTransport,
    options: WorkerLaunchOptions<T>,
    sharedMemory: SharedMemoryModuleDeclaration | undefined,
  ): Promise<void> | undefined {
    const hasPreloaded = this.admissions.hasPreloaded(transport)
    const pendingInPlace = this.admissions.inPlaceFor(transport)
    let evictedInPlaceStop: Promise<void> | undefined
    if (pendingInPlace && (pendingInPlace.evictedForExposure || !pendingInPlace.canReuse())) {
      evictedInPlaceStop = pendingInPlace.evictForExposure()
      this.admissions.clearInPlace(transport)
    }
    const hasInPlace = this.admissions.hasInPlace(transport)
    const eligibleForMainSpare =
      !hasPreloaded &&
      !hasInPlace &&
      isMainSpareEligible(options, undefined, sharedMemory, this.owners.workers.speculatesMain)
    const takesStandingSpare =
      hasInPlace ||
      (eligibleForMainSpare &&
        this.owners.workers.hasMainSpare() &&
        !this.owners.workers.hasUnstoppedMainSpare())
    if (
      options[preview1Launch] === true &&
      !options.graphics &&
      !takesStandingSpare &&
      this.owners.workers.hasReclaimableMainSpare()
    ) {
      const room = this.owners.workers.evictAndSettleMainSpareRoom()
      if (room) {
        const error = new DOMException("Waiting for spare Worker slot", QUOTA_EXCEEDED_ERROR)
        launchRoom.set(error, room)
        throw error
      }
    }
    return evictedInPlaceStop
  }

  private launchOwnedWorker<T extends RuntimeWorkerRequest>(
    context: ProcessContext,
    options: WorkerLaunchOptions<T>,
    diagnostics: OperationOwner | undefined,
    egress: NetworkEgress | undefined,
    sharedMemory?: SharedMemoryModuleDeclaration,
  ): ProcessHandle {
    if (this.host.suspended()) {
      options.network?.dispose()
      throw new Error("Process broker is disposed")
    }
    const transport = this.owners.transport.get(context.pid)
    if (
      !transport ||
      transport.generation !== context.generation ||
      this.children.has(context.pid)
    ) {
      options.network?.dispose()
      throw new Error(
        !transport ? "process has no admitted worker transport" : "process already has a worker",
      )
    }
    const evictedInPlaceStop = this.prepareLaunchSlot(transport, options, sharedMemory)
    const state = workerProcessState(transport)
    const filesystem = filesystemIdentity(transport)
    const admission = this.admissions.forLaunch(
      transport,
      context.request.executable,
      filesystem.laneId,
      options,
      sharedMemory,
    )
    const launch = this.host.launchState(context)
    const start = launch.pending?.start ?? processStartRecord(context)
    const main = this.main.prepare(transport, state, start, options, admission, context)
    const child = this.installImage(main, context, launch, egress)
    const operations = this.captureOperations(child, options, diagnostics)
    try {
      if (child.sharedGuest) bindSharedGuest(context, child.sharedGuest, options)
      this.owners.rootDirectories.bindPipeRegistry(transport)
      if (options.memoryGroup)
        child.group = this.host.admitGroupMember(
          context.pid,
          transport,
          options.memoryGroup,
          admission.ticket.group,
        )
      if (readOutcome(context.outcome))
        throw new ProcessError(ProcessErrno.SRCH, "process exited before worker construction")
      const posted = this.main.attach(child, options, admission)
      context.registerRevocation(() => child.output!.close())
      context.registerRevocation(() => revokeMainAttachmentsNow(child))
      this.main.construct(child, options, admission.preloaded, undefined, admission.inPlace)
      this.host.watch()
      this.main.publish(
        child,
        options,
        admission,
        posted,
        {
          message: (data) => this.childMessage(child, options, data),
          error: (event) => this.childError(child, event),
          publicationFailed: () => this.abortChildStartup(child),
        },
        operations,
      )
    } catch (error) {
      const inPlaceRoom =
        evictedInPlaceStop ??
        (admission.inPlace?.evictedForExposure ? admission.inPlace.evictForExposure() : undefined)
      if (inPlaceRoom && isWorkerQuotaError(error)) launchRoom.set(error, inPlaceRoom)
      child.group?.abort()
      admission.attachHeadroom?.release()
      // Does nothing once a Worker can have the memory, as an exec's has before this launch.
      admission.ticket.abort()
      if (!child.failed && !child.workerImage?.posted) this.abortChildStartup(child)
      throw error
    }
    return { terminate: () => this.stopWorker(child) }
  }

  private installImage(
    main: MainImage,
    context: ProcessContext,
    launch: ImageLaunch,
    egress: NetworkEgress | undefined,
  ) {
    const child = Object.assign(main, {
      context,
      launch,
      nativeReturned: this.host.nativeReturn(context.pid),
    })
    this.captureImageState(child)
    this.children.set(context.pid, child)
    this.egress.hold(context.pid, egress)
    context.registerRevocation(() => this.disposeNetwork(child))
    return child
  }

  retireContinuationParents(): Promise<void> | undefined {
    return retirePreparedContinuationParents(this.children.values(), (ownerImage) =>
      this.host.retireProcessOwnerImage(ownerImage),
    )
  }

  reserveRestore(parent: RuntimeChild, pid: number) {
    return reserveSharedFork(this.owners.sharedGuests, parent, pid)
  }

  restoreParent(attempt: RestoreRegistration["attempt"]) {
    return findRestoreParent(this.children, attempt)
  }

  prepareRestore(launch: RestoreLaunch): RestoringWorker {
    return prepareRestoreImage(launch, this.restoreHost())
  }

  private restoreHost(): RestoreImageHost {
    return {
      main: this.main,
      admissions: this.admissions,
      workers: this.owners.workers,
      sharedGuests: this.owners.sharedGuests,
      pipeReturns: this.owners.pipeReturns,
      lifetimes: this.#lifetimes,
      directories: this.#directories,
      egress: this.egress,
      host: this.host,
      detachAttachments: (child, witness) => this.detachAttachments(child, witness),
      settleUnmapping: (child) => this.settleUnmapping(child),
      stopUnproven: (child) => this.stopUnproven(child),
      installImage: (main, context, options, egress) =>
        this.installImage(main, context, options, egress),
      acceptAdapter: (pid, generation, handle) => this.acceptAdapter(pid, generation, handle),
      stopWorker: (child) => this.stopWorker(child),
      childMessage: (child, options, data) => this.childMessage(child, options, data),
      childError: (child, event) => this.childError(child, event),
    }
  }

  private abortChildStartup(child: RuntimeChild): void {
    abortMainChildStartup(
      {
        sharedGuests: this.owners.sharedGuests,
        terminalOutputs: this.owners.terminalOutputs,
        disposeNotifications: (target) => this.disposeNotifications(target),
        disposeNetwork: (target) => this.disposeNetwork(target),
      },
      child,
    )
  }
  /**
   * The owner reserved a thread for `thread-spawn` and asks for its image. The thread component
   * builds it through the same launcher steps as its process's main image.
   */
  launchThread(payload: ThreadLaunchPayload): void {
    this.#threads.launch(payload)
  }
  /** Thread image `key` announced its exit. */
  threadExiting(key: number): void {
    this.#threads.exiting(key)
  }
  private threadLaunchHost(): ThreadLaunchHost {
    return (this.#threadHost ??= {
      reservations: this.options.reservations,
      threadParks: this.threadParks,
      socketLanes: this.socketLanes,
      egress: this.egress,
      laneProcess: (pid, generation, graphics) => this.laneProcess(pid, generation, graphics),
      filesystem: this.options.filesystem,
      workers: this.owners.workers,
      pipes: this.owners.pipes,
      pipeReturns: this.owners.pipeReturns,
      terminalOutputs: this.owners.terminalOutputs,
      hostIdentity: this.owners.hostIdentity,
      bootEpochNs: this.owners.bootEpochNs,
      images: this.host,
      registerPark: (pid, view) => this.owners.signals.registerPark(pid, view),
      mainImage: (pid, key) => {
        const child = this.children.get(pid)
        return child?.ownerImage === key && this.currentChild(child) ? child : undefined
      },
      enrollOperations: (main, tid) => this.enrollThreadOperations(main, tid),
      processMessage: (main, thread, data) => this.threadProcessMessage(main, thread, data),
      processEnded: (main, data) => {
        if (!this.currentChild(main)) return
        if (replacedCleanupFailed(main.context, data)) return
        if (deferCompletion(main, data, this.host)) return
        reportImageExit(main.context, data)
      },
      processFailed: (main, { tid, threadPark }, error) => {
        if (!this.currentChild(main)) return
        main.context.fail(error, threadPark.permitted ? tid : undefined)
      },
    })
  }
  #threadHost?: ThreadLaunchHost
  /** A thread image of `main`'s process gets a diagnostics row when its main image has one. */
  private enrollThreadOperations(
    main: RuntimeChild,
    tid: number,
  ): GuestOperationBinding | undefined {
    if (main.operationCapture === undefined) return
    try {
      return this.#operations?.enroll(main.identity.pid, main.generation, tid)
    } catch {
      return
    }
  }
  /** A runtime-proc message from a thread image of `main`'s process. */
  private threadProcessMessage(
    main: RuntimeChild,
    thread: ThreadImageRecord,
    data: WorkerProcessMessage,
  ): void {
    if (!this.currentChild(main)) return
    let selected: ReturnType<typeof readOutcome>
    try {
      selected = readOutcome(main.context.outcome)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      selected = null
    }
    this.childProcessMessage(
      main,
      data,
      main.sharedGuest!.launch!,
      selected,
      !thread.sibling ||
        isRevoked(thread.sibling) ||
        thread.worker.state !== ThreadWorkerState.RUNNING,
      thread.ownerImage,
    )
  }
  /** The `settlePorts` step of the image registered with the owner as `key`, if still known. */
  settleOwnerPorts(key: number): void {
    for (const child of this.children.values()) {
      if (child.ownerImage === key) this.settlePorts(child)
      if (!child.sharedGuest) continue
      for (const thread of child.sharedGuest.threads.values())
        if (thread.ownerImage === key) thread.worker.image.retireUnstarted()
    }
  }
  private handleImmediateChildMessage<T extends RuntimeWorkerRequest>(
    child: RuntimeChild,
    options: WorkerLaunchOptions<T>,
    data: RuntimeWorkerMessage,
  ): boolean {
    if (data.type === WorkerMessageType.CAPTURE) {
      if (child.continuation && child.ownerImage)
        this.host.captured?.(child.ownerImage, data.snapshot)
      return true
    }
    if (data.type === WorkerMessageType.SHARED_CONTROL_ALLOCATION) {
      recordMainControlBytes(child, data.buffer)
      if (!options.graphics) child.workerImage?.controlAllocated(data.buffer)
      return true
    }
    if (data.type === WorkerMessageType.OBSERVATION_ERROR) {
      const error = new Error(data.message)
      child.idleFailure ??= { error }
      child.execUnwind?.fail(error)
      this.host.report(error)
      return true
    }
    if (data.type === WorkerMessageType.TERMINAL_OUTPUT) {
      // Bytes the guest was told it wrote are delivered even after a signal won.
      this.owners.terminalOutputs.service(child.identity.rootPid)
      return true
    }
    if (data.type === WorkerMessageType.EXEC_UNWOUND) {
      child.execUnwind?.acknowledge(data.generation)
      return true
    }
    if (data.type === WorkerMessageType.IDLE_FAILED) {
      const error = new ProcessError(ProcessErrno.IO, `idle exec Worker failed: ${data.message}`)
      child.idleFailure ??= { error }
      child.execUnwind?.fail(error)
      return true
    }
    return false
  }
  private childMessage<T extends RuntimeWorkerRequest>(
    child: RuntimeChild,
    options: WorkerLaunchOptions<T>,
    data: RuntimeWorkerMessage,
  ): void {
    const context = child.context
    const filesystem = child.filesystem
    if (!this.currentChild(child)) {
      this.owners.admission.traceProcess(child.identity, "dropped", "stale-image")
      return
    }
    if (this.handleImmediateChildMessage(child, options, data)) return
    const filesystemRevoked = data.type === WORKER_PROCESS_MESSAGE && isRevoked(filesystem)
    let selected: ReturnType<typeof readOutcome>,
      entered = false
    try {
      selected = readOutcome(context.outcome)
      if (data.type === WorkerMessageType.ERROR) entered = startStatus(context.outcome) === 0
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      if (data.type !== WORKER_PROCESS_MESSAGE) return
      selected = null
    }
    if (data.type === WORKER_PROCESS_MESSAGE) {
      this.childProcessMessage(child, data, options, selected, filesystemRevoked, child.ownerImage)
      return
    }
    if (data.type === WorkerMessageType.CLEANUP_ERROR) {
      const cleanupError = new Error(`Worker replacement cleanup: ${data.message}`)
      child.idleFailure ??= { error: cleanupError }
      child.execUnwind?.fail(cleanupError)
      if (this.options.table.get(context.pid)?.image.phase === ImagePhase.RETIRING) {
        child.failed = true
        context.fail(cleanupError)
        return
      }
      if (replacedCleanupFailed(context, data)) return
      if (deferCompletion(child, data, this.host)) return
      child.failed = true
      if (data.cleanupErrors.length)
        this.host.report(new Error(`${data.message}: ${data.cleanupErrors.join("; ")}`))
      if (data.signal) context.defaultSignal(data.signal)
      else context.exit(data.code)
      this.stopSafely(child)
      return
    }
    if (data.type !== WorkerMessageType.EXIT && data.type !== WorkerMessageType.ERROR) {
      options.onMessage?.(data, context)
      return
    }
    child.execUnwind?.fail(new Error("Worker ended during in-place exec unwind"))
    if (!deferCompletion(child, data, this.host)) this.finishWorkerMessage(child, data, entered)
  }
  private childProcessMessage(
    child: RuntimeChild,
    data: WorkerProcessMessage,
    options: WorkerLaunchOptions,
    selected: ProcessExit | null,
    filesystemRevoked: boolean,
    key: number | undefined,
  ): void {
    if (workerProcessDirectoryId(data.transport) !== workerProcessDirectoryId(child.transport))
      return
    if (senderRevoked(selected, filesystemRevoked)) {
      this.host.rejectRuntimeMessage(data, child.context.pid)
      return
    }
    const message = this.executableMessage(data, options.executableName)
    void this.host
      .runtimeMessage(
        message,
        child.context.pid,
        key === undefined ? undefined : { key, generation: child.generation },
      )
      .catch((error) => this.host.report(error))
  }
  private finishWorkerMessage(
    child: RuntimeChild,
    data: Extract<
      RuntimeWorkerMessage,
      { type: typeof WorkerMessageType.EXIT | typeof WorkerMessageType.ERROR }
    >,
    entered: boolean,
  ): void {
    const { context, filesystem } = child
    // Another image of a threaded process may still be inside a lane section: the process's stop
    // fences the lanes before anything is reaped.
    const alone = !child.sharedGuest?.threads.size
    child.acknowledged = alone
    // The terminal claim comes first; resources retire after it.
    reportImageExit(context, data, entered)
    if (!entered && data.type === WorkerMessageType.ERROR)
      settlePendingDirectoryDiagnostic(child.transport)
    this.disposeNotifications(child)
    this.disposeNetwork(child)
    if (alone) child.reaped = this.options.filesystem.reap(filesystem)
    if (child.reaped) void child.reaped.catch(() => {})
    if (data.cleanupErrors?.length)
      this.host.report(new Error(`Worker cleanup: ${data.cleanupErrors.join("; ")}`))
  }
  private executableMessage(
    message: WorkerProcessMessage,
    name?: (executable: string) => string,
  ): WorkerProcessMessage {
    if (!name) return message
    if (message.operation === ProcOperation.EXEC)
      return {
        ...message,
        request: { ...message.request, executable: name(message.request.executable) },
      }
    return message
  }
  private childError(child: RuntimeChild, event: ErrorEvent): void {
    const context = child.context
    event.preventDefault()
    if (!this.currentChild(child)) {
      this.owners.admission.traceProcess(child.identity, "dropped", "stale-image")
      return
    }
    child.failed = true
    child.execUnwind?.fail(
      event.error ?? new Error(event.message || "Worker failed during in-place exec unwind"),
    )
    confirmClaimantCrash(child, MAIN_THREAD_ID)
    let status: number
    try {
      status = startStatus(context.outcome)
    } catch (error) {
      // Browser error delivery may outlive collection; it cannot target a recycled row.
      if (
        error instanceof ProcessError &&
        (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
      ) {
        this.disposeNetwork(child)
        return
      }
      throw error
    }
    // The terminal claim comes first; the network and an unstarted bootstrap retire after it.
    if (status !== 0) {
      context.startFailed(event.error ?? new Error(event.message))
      settlePendingDirectoryDiagnostic(child.transport)
    } else
      context.fail(
        new Error(event.message),
        child.threadPark?.permitted ? MAIN_THREAD_ID : undefined,
      )
    if (canConfirmImageExit(child)) this.disposeNetwork(child)
  }
  private quiesceChild(child: RuntimeChild): void | Promise<void> {
    if (child.acknowledged) return
    if (child.quiescence) return child.quiescence
    if (!this.settlePorts(child)) {
      const threads = child.sharedGuest?.threads
      if (!threads?.size)
        return (child.quiescence = this.options.filesystem.quiesce(child.filesystem))
      // The identity is already revoked. Quiescing it also detaches every sibling's port.
      const settled = Array.from(threads.values(), ({ worker }) => worker.image.settleBootstrap())
      return (child.quiescence = Promise.all(settled).then(() =>
        this.options.filesystem.quiesce(child.filesystem),
      ))
    }
    // A guest stopped before it started has no section to join: release it like an exit.
    child.reaped = this.options.filesystem.reap(child.filesystem)
    return (child.quiescence = Promise.resolve(child.reaped).catch(() => {}))
  }
  /**
   * Runs before every release of a peer of a port the guest's bootstrap carried: its filesystem
   * lane, notification relay registration, network and graphics. A guest that has not reported
   * its start is terminated first (see WorkerImage.retireUnstarted); returns whether main's was.
   * Only filesystem quiescence releases other images' ports too (see quiesceChild).
   */
  private settlePorts(child: RuntimeChild): boolean {
    return child.workerImage?.retireUnstarted() ?? false
  }
  /**
   * The image fence's step of the revocation: its filesystem lane's quiescence. The owner's
   * acknowledgement is joined by the stop, before terminate, never by the fence: an owner
   * request still in flight may need the fence to finish.
   */
  private filesystemRevoked(child: RuntimeChild): void | Promise<void> {
    if (child.replacing && child.revoked) return child.revocation
    void revokeMainAttachments(child)
    return (
      child.attachments?.revoked(AttachmentName.FS, MAIN_THREAD.tid) ?? this.quiesceChild(child)
    )
  }
  private disposeNetwork(child: RuntimeChild): void {
    this.settlePorts(child)
    void revokeMainAttachments(child)
    try {
      child.graphics?.dispose()
    } catch (error) {
      this.host.report(error)
    }
    const network = child.network
    child.network = undefined
    try {
      network?.dispose()
    } catch (error) {
      this.host.report(error)
    }
  }
  private disposeNotifications(child: RuntimeChild | undefined): void {
    if (!child?.notifications) return
    this.settlePorts(child)
    void child.notifications.dispose().catch((error) => this.host.report(error))
  }
  private async stopNotifications(child: RuntimeChild, errors: unknown[]): Promise<boolean> {
    this.settlePorts(child)
    try {
      await child.notifications?.dispose()
      return true
    } catch (error) {
      errors.push(error)
      return false
    }
  }
  launchPending(pid: number): ImageLaunch["pending"] {
    return this.children.get(pid)?.launch.pending
  }

  launches(): readonly ImageLaunch[] {
    return Array.from(this.children.values(), (child) => child.launch)
  }
  private captureImageState(child: RuntimeChild): void {
    const pid = child.context.pid
    if (this.owners.rootDirectories.hasRoot(pid)) return
    Object.assign(child, this.host.takeController(pid))
    this.host.forgetController(pid)
  }
  /**
   * A delayed notice can only prompt a check of this generation's own state: the process cells
   * for the main image's wait, and each secondary's own hint for its wait. The owner writes a hint
   * before it sends the notice, and a waiter registers before it probes.
   */
  wakeSignalWait(pid: number, directoryId: string): void {
    const child = this.children.get(pid)
    const shared = child?.sharedGuest
    if (!child || !shared || shared.sealed || shared.ended || child.group) return
    if (child.revocation || child.failed || child.stopping || child.stopped || child.replacing)
      return
    if (isRevoked(child.filesystem) || workerProcessDirectoryId(child.transport) !== directoryId)
      return
    const record = this.options.table.get(pid)
    if (record?.rootPid === undefined || record.revoked || record.result) return
    const root = this.owners.rootDirectories.transportFor(record.rootPid)
    if (!root || workerProcessDirectoryId(root) !== directoryId) return
    const image = record.image
    if (image.phase !== ImagePhase.CURRENT || image.generation !== child.generation) return
    const { signals, imageAdmission } = workerProcessState(child.transport)
    if (!epochAdmits(signals.arbiter, imageAdmission, child.generation)) return
    if (readOutcome(signals.outcome)) return
    if (mayHoldPendingSignal(signals.signalState)) shared.wakeSignalWait?.()
    for (const thread of shared.threads.values()) {
      const hint = parkLaneThreadSignal(thread.threadPark.sab)
      if (Atomics.load(hint, 0) !== NO_THREAD_SIGNAL) thread.wakeSignalWait?.()
    }
  }
  private currentChild(child: RuntimeChild): boolean {
    const image = this.options.table.get(child.context.pid)?.image
    return (
      this.children.get(child.context.pid) === child &&
      image?.generation === child.generation &&
      (image.phase === ImagePhase.CURRENT || image.phase === ImagePhase.RETIRING)
    )
  }
  canExec(transport: WorkerProcessTransport, caller?: ExecCaller): boolean {
    const pid = transport.pid
    const child = this.children.get(pid)
    if (child?.workerImage?.acquired !== true || child.generation !== caller?.generation)
      return false
    if (child.sharedGuest && !this.options.filesystem.endLane) return false
    const record = this.options.table.get(pid)
    if (record?.processKind !== "process" || !this.currentChild(child)) return false
    if (child.stopped || child.stopping || child.failed || child.replacing) return false
    if (!this.options.filesystem.revokeLane || !this.options.filesystem.retirePredecessor)
      return false
    const directories = this.owners.rootDirectories
    const rootTransport = directories.transportFor(pid)
    const isBootRoot =
      rootTransport !== undefined && directoryReaperPid(rootTransport.directory) !== 0
    if (
      !isBootRoot &&
      (rootTransport || directories.reserved(pid) || directories.hasAllocation(pid))
    )
      return false
    const image = record.image
    if (image.phase !== ImagePhase.CURRENT || child.generation !== transport.generation)
      return false
    if (image.request?.worker) return false
    return workerProcessDirectoryId(child.transport) === workerProcessDirectoryId(transport)
  }
  commitReplacement(
    pid: number,
    generation: number,
    resolved: ResolvedExecutable,
    caller: ExecCaller | undefined,
    threadCpuMicros: number,
  ): ReplacementAdmission {
    const child = this.children.get(pid)
    if (
      !child ||
      child.generation !== generation ||
      !caller ||
      !this.canExec(child.transport, caller)
    )
      throw new ProcessError(ProcessErrno.NOTSUP, "replacement lost its owned source image")
    const membership = this.closeReplacementGroup(child, resolved)
    const state = workerProcessState(child.transport)
    return {
      rollback: () => membership?.rollback(),
      sealed: () => !epochAdmits(state.signals.arbiter, state.imageAdmission, generation),
      seal: async () => {
        await this.host.sealExec(pid, generation, caller.key, threadCpuMicros)
        if (readOutcome(child.context.outcome)) return
        child.replacing = true
        const shared = child.sharedGuest
        if (!shared) return
        shared.backing.seal()
        shared.sealed = true
      },
      stopSiblings: async () => {
        this.#threads.cancel(child)
        if (!child.sharedGuest?.workers.size) return
        try {
          await this.#threads.stopSiblings(child, caller.key, () => this.stopFormerMain(child))
        } finally {
          // A signal may have selected the outcome in a sibling just before its Worker stopped.
          // Its output has drained and no completion message can still arrive.
          if (this.currentChild(child) && publishSelected(child.context.outcome))
            child.sharedGuest.ended = true
        }
      },
    }
  }

  /** A secondary called exec. Stop main without dropping the process or the caller's lane. */
  private stopFormerMain(child: RuntimeChild): Promise<void> {
    return stopFormerMainImage({ filesystem: this.options.filesystem, host: this.host }, child)
  }
  private closeReplacementGroup(
    child: RuntimeChild,
    resolved: ResolvedExecutable,
  ): { rollback(): void } | undefined {
    if (!child.group) return
    if (resolved.kind !== "module" || resolved.execution?.kind !== ExecutionKind.HOST)
      throw new ProcessError(ProcessErrno.NOTSUP, "shared caller requires a bound host-only target")
    const directory = child.transport.directory
    const version = directoryAdmissionVersion(directory)
    this.host.checkGroupIntents(child.context.pid, child.identity.directory, directory)
    commitDirectoryAdmission(directory, version)
    return child.group.closeAdmission()
  }
  private imageFence(child: RuntimeChild): Promise<void> {
    if (child.fence) return child.fence
    // A synchronous throw is the fence's rejection, as an asynchronous one is: every caller then
    // observes one settled fence instead of re-running the revocation and quiescence.
    const started = joinStarted((pending) => this.startImageFence(child, pending))
    return (child.fence = (started ?? Promise.resolve()).then(() => {
      child.controllerQuiet = true
    }))
  }
  private startImageFence(child: RuntimeChild, pending: StartedPart[]): void {
    const controller = child.controller
    child.revokeController?.()
    pending.push(child.controllerQuiet ? undefined : controller?.quiesce?.())
    pending.push(this.filesystemRevoked(child))
    // A singleton adapter can hold a filesystem section outside its request lane.
    // Threaded images share the section count and settle their lanes individually.
    if (child.replacing && !child.sharedGuest) pending.push(waitForVfsQuiescence(child.filesystem))
    if (controller?.filesystem && controller.filesystem.sections !== child.filesystem.sections)
      pending.push(this.options.filesystem.quiesce(controller.filesystem))
  }
  private stop(child: RuntimeChild): Promise<void> {
    this.host.closeObservation(child.context.pid)
    return Promise.resolve(this.stopPhysical(child)).then(() =>
      this.host.finalizeProcess(child.context.pid),
    )
  }
  private stopWorker(child: RuntimeChild): Promise<void> {
    return child.replacing ? this.stopNativeResources(child) : this.stop(child)
  }
  private stopPhysical(child: RuntimeChild, replacing = false): void | Promise<void> {
    if (child.stopping) return child.stopping
    // Select SIGKILL before the quiesce fence revokes the filesystem: a guest that notices the
    // revocation first would otherwise exit 1 instead of reporting the stop's SIGKILL (137).
    // No change once an outcome is settled; exec replacement must not end the process.
    if (!replacing && !child.replacing) this.host.signalStop(child.context.pid)
    child.stopping = this.runStopPhysical(child, replacing)
    this.#imageStops.set(child.context.pid, child.stopping)
    return child.stopping
  }
  private runStopPhysical(child: RuntimeChild, replacing: boolean): Promise<void> {
    return runMainPhysicalStop(this.mainStopHost(), child, replacing)
  }
  private settleUnmapping(child: MainImage, replacing = false): Promise<void> | undefined {
    return settleMainUnmapping(this.mainStopHost(), child, replacing)
  }
  /** The image's stop failed: what its Worker could reach stays held. */
  private stopUnproven(child: MainImage): void {
    stopMainUnproven(this.mainStopHost(), child)
  }
  /** The stop witness of the image's Worker: its attachments detach and the epoch closes. */
  private detachAttachments(child: MainImage, witness: DetachWitness): void {
    detachMainAttachments(child, witness)
  }
  private stopNativeResources(child: RuntimeChild): Promise<void> {
    return stopMainNativeResources(this.mainStopHost(), child)
  }
  private stopSafely(child: RuntimeChild): void {
    try {
      const pending = this.stop(child)
      if (pending !== undefined) void pending.catch((error) => this.host.report(error))
    } catch (error) {
      this.host.report(error)
    }
  }
}
