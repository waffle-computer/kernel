import { SleepComponent } from "./sleep/component.js"
import { MainLaunchPlan } from "./sleep/plan.js"
import type { CompanionModuleCache } from "../../interrupt/companion-store.js"
import { ThreadParkManager } from "./threads/park.js"
import type { ContextKey } from "../../vfs/types.js"
import { isMainSpareEligible, MainImageLauncher, type MainImage } from "./threads/main-launch.js"
import { QUOTA_EXCEEDED_ERROR } from "./workers/spare-worker.js"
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
import { checkGuestImage } from "./workers/guest-admission.js"
import { filesystemIdentity } from "./descriptor-transport.js"
import { HeldLanes } from "./retirement/held-lanes.js"
import { HeldLifetimes } from "./retirement/held-lifetimes.js"
import { exposeTransportPipes, inheritedPipes, type PipeReturns } from "./pipes/returns.js"
import { KernelMappedPipes, MappedDirectories } from "./mapped-directories.js"
import { joinStarted, type StartedPart } from "../../proc/supervisor/join-started.js"
import {
  canConfirmImageExit,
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
import { exposeHardware } from "./threads/hardware-attachment.js"
import { commandImageHardware, hasCommandImageHardware } from "../hardware-launch.js"
import type { GraphicsGrant } from "../display/protocol.js"
import { bytes } from "../../memory/reservations.js"
import { canExecImage, commitImageReplacement } from "./exec/replacement.js"
import { ExecReservations } from "./exec/reservations.js"
import {
  createImageControlHold,
  createNotificationStateHold,
  exposeMainWorkerCharges,
  InPlaceHandoffState,
  type ImageControlHold,
  type InPlaceHandoff,
  type NotificationStateHold,
} from "./exec/in-place.js"
import {
  handleChildProcessMessage,
  handleMainChildError,
  handleMainChildMessage,
  type MainChildMessageHost,
} from "./threads/child-messages.js"
import {
  planInPlaceExec,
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
import { type SenderAdmission, type ChildExecAccessState } from "./sender-admission.js"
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
import { isCollectedProcess } from "../../proc/directory.js"
import { mayHoldPendingSignal } from "../../proc/signals.js"
import { NO_THREAD_SIGNAL, parkLaneThreadSignal } from "../../core/control/park-lane.js"
import { epochAdmits, MAIN_THREAD_ID } from "../../proc/directory/arbiter.js"
import { bindMainImage, MAIN_THREAD, revokeMainAttachments } from "./threads/main-revocation.js"
import type { ImageHost, ImageLaunch, RuntimeChild, ThreadImageRecord } from "./image-records.js"
import { ThreadWorkerState } from "./threads/worker-record.js"
import {
  type VfsIdentity as FilesystemIdentity,
  isVfsIdentityRevoked as isRevoked,
  waitForVfsQuiescence,
} from "../../vfs/runtime-bridge.js"

import {
  FIRST_IMAGE_GENERATION,
  type ProcessContext,
  type ProcessHandle,
  ProcessErrno,
  ProcessError,
} from "../../proc/types.js"
import { readOutcome } from "../../proc/outcome.js"
import type { WorkerProcessBroker } from "../../proc/worker-broker.js"
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js"
import type { RuntimeWorkerRequest, RuntimeWorkerMessage } from "../worker.js"
import { launchRoom, type LaunchRoom, preview1Launch } from "../../programs/preview1.js"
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
import { ExecutionKind, type ResolvedExecutable } from "../../proc/registry.js"
import { ImagePhase } from "../../proc/table.js"
import { GroupIntent } from "./group-membership.js"

/** Owns each incarnation from local acquisition through its exact physical stop. */
export class ProcessImages {
  private readonly children = new Map<number, RuntimeChild>()
  private readonly admissions: WorkerAdmissions
  readonly sleep: SleepComponent
  readonly plan: MainLaunchPlan
  private readonly main: MainImageLauncher
  readonly execs: ExecReservations
  readonly unproven = new UnprovenWorkers()
  readonly #imageStops = new Map<number, Promise<void>>()
  readonly #pendingInPlace = new Map<number, InPlaceHandoff>()
  readonly #activeHandoffs = new Set<InPlaceHandoff>()
  readonly #notificationHolds = new Set<NotificationStateHold>()
  readonly #imageControls = new Set<ImageControlHold>()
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
      | "idleSleepTimeoutMs"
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
      readonly companions: CompanionModuleCache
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
    if (!isPrivate()) options.reservations.programBuffers.exposeAll()
    this.#lifetimes = new HeldLifetimes(options.reservations, isPrivate)
    this.threadParks = new ThreadParkManager(options.reservations, isPrivate)
    this.admissions = new WorkerAdmissions(
      this.owners.sharedGuests,
      this.threadParks,
      () => options.reservations.sizing.groupShape(options.memoryGroups?.maximumPages),
      (error) => idleRoom(error, owners.workers),
    )
    this.execs = new ExecReservations(this.admissions, options, owners, host, {
      plan: (pid, resolved, transport) => this.planInPlaceExec(pid, resolved, transport),
      loading: (module) => this.plan.loading(module),
      holdRelay: () => this.main.holdRelay(),
    })
    this.egress = new ProcessEgress(options.table)
    this.main = new MainImageLauncher(options, owners, host, this, {
      hardware: (context) => commandImageHardware(context, options.table, owners.commands),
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
      trackNotificationHold: (charge, relayStopped, initiallyExposed) => {
        const hold = createNotificationStateHold(
          charge,
          relayStopped,
          initiallyExposed,
          (settled) => this.#notificationHolds.delete(settled),
        )
        if (charge) this.#notificationHolds.add(hold)
        return hold
      },
      trackImageControls: (buffers) => {
        const hold = createImageControlHold(this.options.reservations, buffers, (settled) => {
          this.#imageControls.delete(settled)
        })
        this.#imageControls.add(hold)
        return hold
      },
    })
    this.socketLanes = new SocketLaneManager({
      reservations: options.reservations,
      activateSocketRouter: options.activateSocketRouter,
      currentSocketRouter: options.currentSocketRouter,
      suspended: () => host.suspended(),
      report: (error) => host.report(error),
    })
    if (!isPrivate()) this.socketLanes.exposeAll()
    this.sleep = new SleepComponent(() => ({
      ...this.mainStopHost(),
      plan: this.plan,
      main: this.main,
      admissions: this.admissions,
      workers: owners.workers,
      prepareCompanion: (module, signal) => {
        const hooks = host.continuationHooks?.()
        return owners.companions.ensureWholeModule(module, {
          hook: hooks?.companionSynthesize,
          deadlineMs: hooks?.companionDeadlineMs,
          signal,
        })
      },
      parks: this.threadParks,
      privateProcesses: isPrivate,
      current: (child) => this.currentChild(child) && !this.handedOut(child.transport),
      idle: (child) => this.socketLanes.canSleep(child.socketLane, child.ownerImage!),
      forgetLane: (key) => this.#workerLanes.delete(key),
      send: (message) => host.sendSleep?.(message),
      joinExec: (transport) => owners.commands.joinExec(transport),
      stopped: (pid, stop) => this.#imageStops.set(pid, stop),
      adopt: (child, launch) => {
        this.children.set(child.identity.pid, child)
        this.egress.acceptImage(child.ownerImage!, child.identity.pid)
        this.sleep.track(child)
        host.watch()
        return {
          message: (data) => this.childMessage(child, launch, data),
          error: (event) => this.childError(child, event),
          publicationFailed: (error) => host.report(error),
        }
      },
    }))
    this.plan = new MainLaunchPlan(
      options,
      this.admissions,
      this.children,
      this.socketLanes,
      this.main,
      this.sleep,
    )
  }

  releaseBeforeAttach(transport: WorkerProcessTransport): void {
    this.admissions.releaseBeforeAttach(transport)
  }

  /** The outbound record and image identity each socket lane of image `generation` serves. */
  laneProcess(pid: number, generation: number, graphics: GraphicsGrant | undefined): LaneProcess {
    return { egress: this.egress.of(pid), image: laneImage(generation, graphics) }
  }

  /** Transports `handOut` gave away: a lane attached to one later has left the runtime too. */
  readonly #handedOut = new WeakSet<WorkerProcessTransport>()

  /** `pid`'s admitted transport, handed out: its lanes, and an exec successor's, stay charged. */
  handOut(pid: number): WorkerProcessTransport | undefined {
    if (this.sleep.request(pid)) return
    const transport = this.owners.transport.get(pid)
    if (!transport) return
    const identity = (transport.data as { filesystem?: FilesystemIdentity } | undefined)?.filesystem
    if (identity && !identity.sab) return undefined
    this.#handedOut.add(transport)
    this.#lifetimes.expose(transport.lifetime)
    this.threadParks.exposePid(pid)
    const child = this.children.get(pid)
    child?.imageControls?.expose()
    if (child) exposeHardware(child)
    exposeTransportPipes(this.options.reservations, transport.resources)
    if (identity) this.options.filesystem.exposeProcess?.(identity.contextKey)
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
      if (unmapped) this.admissions.externalRelease()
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
    this.socketLanes.exposeAll()
    this.owners.terminalOutputs.exposeAll()
    this.options.reservations.programBuffers.exposeAll()
    for (const hold of Array.from(this.#notificationHolds)) hold.expose()
    for (const hold of Array.from(this.#imageControls)) hold.expose()
    for (const child of this.children.values()) {
      exposeMainWorkerCharges(child.workerRecord)
      exposeHardware(child)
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
    return this.children.has(pid) || this.sleep.has(pid)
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

  *pids(): IterableIterator<number> {
    yield* this.children.keys()
    yield* this.sleep.pids()
  }

  *rootPids(): Iterable<number> {
    for (const child of this.children.values()) yield child.identity.rootPid
    yield* this.sleep.roots()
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
    return this.sleep.has(pid) || this.children.get(pid)?.acknowledged
  }

  canConfirmExit(pid: number): boolean | undefined {
    if (this.sleep.has(pid)) return true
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
    if (this.sleep.has(pid)) return this.sleep.quiesce(pid)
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
    return child ? this.stop(child) : this.sleep.stop(pid)
  }

  async stopReplacing(pid: number, generation: number, signal: AbortSignal): Promise<void> {
    const child = this.children.get(pid)
    if (!child || child.generation !== generation)
      throw new Error("replacement lost its image owner")
    this.sleep.retire(child)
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
      handoff.holdTerminalBudget()
      void handoff.evictForExposure()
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
      onUnmapped: (child, proven) => {
        this.sleep.retire(child)
        if (proven) this.admissions.externalRelease()
      },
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
      main: this.main,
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
    return childStops.concat(
      handoffStops,
      Array.from(this.sleep.pids(), (pid) => this.sleep.stop(pid)!),
    )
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

  private preClearSpareForCommandGrants(
    context: ProcessContext,
    options: WorkerLaunchOptions,
  ): void {
    if (options.graphics || options[preview1Launch] !== true) return
    if (!this.owners.workers.hasReclaimableMainSpare()) return
    const { table } = this.options
    const { commands } = this.owners
    if (
      !hasCommandImageGraphics(context, table, commands) &&
      !hasCommandImageHardware(context, table, commands)
    )
      return
    this.requireRunning(context)
    const room = this.owners.workers.evictAndSettleMainSpareRoom()
    if (room) throw this.refusedUntil(room)
  }

  private requireRunning(context: ProcessContext): void {
    if (!readOutcome(context.outcome)) return
    throw new ProcessError(ProcessErrno.SRCH, "process exited before worker admission")
  }

  /** Refuses a launch before it installed anything. Its launcher tries again once `slot` is free. */
  private refusedUntil(slot: Promise<void>): DOMException {
    const refusal = new DOMException("Waiting for spare Worker slot", QUOTA_EXCEEDED_ERROR)
    launchRoom.set(refusal, this.keepFromSpares(slot))
    return refusal
  }

  /** No new spare takes the room before the launch has tried again. */
  private keepFromSpares(settled: Promise<void>): LaunchRoom {
    return { settled, release: this.owners.workers.holdFills() }
  }

  /**
   * Ends a refused launch's wait with its process too, by a kill or with its page, because a stopped
   * Worker may never leave. A wait that fails also fails the launch, which started nothing.
   */
  private untilEnded({ settled, release }: LaunchRoom, context: ProcessContext): LaunchRoom {
    const ended = Promise.withResolvers<void>()
    const forget = context.registerRevocation(ended.resolve)
    const room = settled.catch((failure: unknown) => {
      if (typeof failure === "object" && failure !== null) {
        this.host.neverConstructed(failure, context.pid)
      }
      throw failure
    })
    return { settled: Promise.race([room, ended.promise]).finally(forget), release }
  }

  /**
   * An exec gives up the Worker it was keeping once embedder code can reach the process, and it can
   * lose the relay it was keeping. Wait for the slots they leave before this launch takes a grant
   * or installs its image, because neither can be tried twice.
   */
  private waitForExecSlots(context: ProcessContext, options: WorkerLaunchOptions): void {
    if (context.generation === FIRST_IMAGE_GENERATION) return
    const transport = this.owners.transport.get(context.pid)
    if (transport?.generation !== context.generation) return
    const relay = options[preview1Launch] === true ? this.main.leavingRelay() : undefined
    const handoff = this.admissions.inPlaceFor(transport)
    const exposed = handoff && !handoff.canReuse() ? handoff : undefined
    if (!relay && !exposed) return
    this.requireRunning(context)
    const worker = exposed?.evictForExposure()?.catch((stopError: unknown) => {
      // A launch reports what it failed with only while its process lives.
      if (readOutcome(context.outcome)) this.host.report(stopError)
      throw stopError
    })
    if (!relay && !worker) return
    const spare = this.evictUnusableSpare(transport, options, undefined)
    throw this.refusedUntil(Promise.all([worker, relay, spare]).then(() => {}))
  }

  /**
   * An exec that lost its relay needs a slot for another. Ask while a refusal can still be tried
   * again, for the same reason. The result ends the launch's hold on the relay.
   */
  private startExecRelay(
    context: ProcessContext,
    options: WorkerLaunchOptions,
  ): (() => Promise<void>) | undefined {
    if (context.generation === FIRST_IMAGE_GENERATION || options[preview1Launch] !== true) return
    if (this.host.suspended() || readOutcome(context.outcome)) return
    return this.main.startRelay()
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
    let releaseRelay: (() => Promise<void>) | undefined
    try {
      this.waitForExecSlots(context, options)
      this.preClearSpareForCommandGrants(context, options)
      releaseRelay = this.startExecRelay(context, options)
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
      this.requireRunning(context)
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
        const idle = options[preview1Launch] && !graphics && idleRoom(error, this.owners.workers)
        const room = launchRoom.get(error) ?? (idle && this.keepFromSpares(idle))
        if (room) launchRoom.set(error, this.untilEnded(room, context))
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
    } finally {
      // The new program's own bridge keeps the relay from here.
      releaseRelay?.().catch((error: unknown) => this.host.report(error))
    }
  }

  /** Stops a standing spare that this launch cannot take. Settles once its slot is free. */
  private evictUnusableSpare(
    transport: WorkerProcessTransport,
    options: WorkerLaunchOptions,
    sharedMemory: SharedMemoryModuleDeclaration | undefined,
  ): Promise<void> | undefined {
    const { workers } = this.owners
    if (options[preview1Launch] !== true || options.graphics) return
    if (this.admissions.hasInPlace(transport) || !workers.hasReclaimableMainSpare()) return
    const takesStandingSpare =
      !this.admissions.hasPreloaded(transport) &&
      isMainSpareEligible(options, undefined, sharedMemory, workers.speculatesMain) &&
      workers.hasMainSpare() &&
      !workers.hasUnstoppedMainSpare()
    if (takesStandingSpare) return
    return workers.evictAndSettleMainSpareRoom()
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
    this.plan.beforeLaunch(transport, context, options)
    const room = this.evictUnusableSpare(transport, options, sharedMemory)
    if (room) throw this.refusedUntil(room)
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
    const { child, handle } = this.installImage(main, context, launch, egress)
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
      child.group?.abort()
      admission.attachHeadroom?.release()
      // Does nothing once a Worker can have the memory, as an exec's has before this launch.
      admission.ticket.abort()
      if (!child.failed && !child.workerImage?.posted) this.abortChildStartup(child)
      throw error
    }
    this.sleep.track(child)
    return handle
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
    const handle = bindMainImage(
      context,
      (child.binding = { current: child }),
      (current) => this.disposeNetwork(current),
      (current) => this.stopWorker(current),
      (pid) => this.sleep.stop(pid),
    )
    return { child, handle }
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
      track: (child) => this.sleep.track(child),
      childMessage: (child, options, data) => this.childMessage(child, options, data),
      childError: (child, event) => this.childError(child, event),
    }
  }

  private abortChildStartup(child: RuntimeChild): void {
    abortMainChildStartup(
      {
        sharedGuests: this.owners.sharedGuests,
        terminalOutputs: this.owners.terminalOutputs,
        pipeReturns: this.owners.pipeReturns,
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
      companions: this.owners.companions,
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
    handleChildProcessMessage(
      { host: this.host },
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
  private childMessageHost(): MainChildMessageHost {
    return {
      table: this.options.table,
      filesystem: this.options.filesystem,
      admission: this.owners.admission,
      pipeReturns: this.owners.pipeReturns,
      terminalOutputs: this.owners.terminalOutputs,
      host: this.host,
      currentChild: (child) => this.currentChild(child),
      disposeNotifications: (child) => this.disposeNotifications(child),
      disposeNetwork: (child) => this.disposeNetwork(child),
      stopSafely: (child) => this.stopSafely(child),
    }
  }
  private childMessage<T extends RuntimeWorkerRequest>(
    child: RuntimeChild,
    options: WorkerLaunchOptions<T>,
    data: RuntimeWorkerMessage,
  ): void {
    if (child.sleep && this.sleep.worker(child, data)) return
    handleMainChildMessage(this.childMessageHost(), child, options, data)
  }
  private childError(child: RuntimeChild, event: ErrorEvent): void {
    handleMainChildError(this.childMessageHost(), child, event)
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
  private execReplacementHost() {
    return {
      children: this.children,
      table: this.options.table,
      filesystem: this.options.filesystem,
      rootDirectories: this.owners.rootDirectories,
      threads: this.#threads,
      host: this.host,
      currentChild: (child: RuntimeChild) => this.currentChild(child),
      stopFormerMain: (child: RuntimeChild) => this.stopFormerMain(child),
    }
  }
  canExec(transport: WorkerProcessTransport, caller?: ExecCaller): boolean {
    return canExecImage(this.execReplacementHost(), transport, caller)
  }
  commitReplacement(
    pid: number,
    generation: number,
    resolved: ResolvedExecutable,
    caller: ExecCaller | undefined,
    threadCpuMicros: number,
  ): ReplacementAdmission {
    return commitImageReplacement(
      this.execReplacementHost(),
      pid,
      generation,
      resolved,
      caller,
      threadCpuMicros,
    )
  }

  /** A secondary called exec. Stop main without dropping the process or the caller's lane. */
  private stopFormerMain(child: RuntimeChild): Promise<void> {
    return stopFormerMainImage({ filesystem: this.options.filesystem, host: this.host }, child)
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
