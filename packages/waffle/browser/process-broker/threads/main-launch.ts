import { canSleepImage, sleepControls } from "./sleep-control.js"
import { COMPANION_TRANSFER_BYTES } from "../../../core/control/companion-transfer.js"
import { continuationImageOf, pinContinuationImage } from "../../../interrupt/companion-store.js"
import { moduleMemoryDeclarations, threadModuleDeclaration } from "../../../memory/declarations.js"
import { CompanionTransferResponder } from "../continuation/companion-transfer.js"
import { probeFork } from "../continuation/hooks.js"
import { preparedContinuations } from "../../../core/wasi/preview1-abi-summary.js"
import type { RestoreRegistration } from "../../../proc/owner/service-messages.js"
import type { RestoreSource } from "../../worker/contracts.js"
import { filesystemIdentity } from "../descriptor-transport.js"
import { registerOwnerWithThreadPark, ThreadParkRecipient } from "./park.js"
import { abandonSharedGuest, transferSharedGuest } from "./shared-memory.js"
import type { RestoreLaunch } from "../continuation/launch.js"
import type { BufferShape } from "../../../memory/charges.js"
import { bytes, type BufferCharge } from "../../../memory/reservations.js"
import {
  OWNER_BODY_INITIAL_BYTES,
  OWNER_BODY_MAX_BYTES,
  OWNER_LANE_BYTES,
} from "../../../proc/owner/lane.js"
import { NET_LANE_BYTES } from "../../net/socket-lane-layout.js"
import { TERMINAL_ORDER_BYTES, TERMINAL_OUTPUT_BUFFER_BYTES } from "../../terminal-output.js"
import type { MainCompanionPlan, WorkerAdmissions, WorkerAdmission } from "../worker-plan.js"
import { lostImageReleases, MAIN_THREAD, settleExecLane } from "./main-revocation.js"
import { MAIN_THREAD_ID } from "../../../proc/directory/arbiter.js"
import { WorkerImage, type PreparedWorker } from "../worker-image.js"
import {
  isBuiltinNotificationSource,
  isBuiltinPreview1Source,
  RuntimeService,
  serviceWorkerSource,
  type WorkerSource,
} from "../../worker/source.js"
import { claimBootstrapCapabilities, claimImageCapabilities } from "../bootstrap-claims.js"
import { processStartRecord, type ProcessStartRecord } from "../../process-start.js"
import {
  createNotificationBridge,
  holdNotificationRelay,
  leavingNotificationRelay,
  startNotificationRelay,
  NOTIFICATION_STATE_BYTES,
  type NotificationBridge,
} from "../../notification-relay.js"
import type { ImageHost, RuntimeChild } from "../image-records.js"
import type {
  VfsConnection as FilesystemConnection,
  VfsIdentity as FilesystemIdentity,
} from "../../../vfs/runtime-bridge.js"
import { ProcessErrno, ProcessError, type ProcessContext } from "../../../proc/types.js"
import { serializeOutcome } from "../../../proc/outcome.js"
import {
  workerProcessDirectoryId,
  type WorkerProcessTransport,
} from "../../../proc/worker-client.js"
import { preview1Launch } from "../../../programs/preview1.js"
import { exposeHardware, hardwareAttachment, hasHardware } from "./hardware-attachment.js"
import type { GraphicsConnection } from "../../display/protocol.js"
import type { GuestOperationBinding } from "../../operations/protocol.js"
import type { WorkerLaunchOptions } from "../contracts.js"
import {
  createMainWorkerRecord,
  hasEligibleInPlacePrivateMemory,
  type ImageControlHold,
  type InPlaceHandoff,
  type NotificationStateHold,
} from "../exec/in-place.js"
import type { PreloadedImage } from "../exec/preloaded-image.js"
import { inheritedAllocationIds } from "../pipes/returns.js"
import type { ProcessImages } from "../process-images.js"
import { requestMappedBytes } from "../workers/stop-drain.js"
import {
  AttachmentName,
  filesystemAttachment,
  graphicsAttachment,
  ownerAttachment,
  parkAttachment,
  perThreadAttachment,
  socketAttachment,
  ThreadAttachmentEpoch,
  waitAttachment,
  type OwnerRegistration,
  type PostedAttachments,
  type ThreadAttachmentProvider,
} from "./attachments.js"
export type MainImage = Omit<RuntimeChild, "context"> & { context?: ProcessContext }
function liveImage(child: MainImage): child is RuntimeChild {
  return child.context !== undefined
}

function bootstrapTransport(child: MainImage): WorkerProcessTransport {
  const { transport, filesystem } = child
  if (!child.sleepWake) return transport
  return {
    ...transport,
    exactDescriptors: true,
    bindings: [],
    resources: [],
    data: { ...(transport.data as object), filesystem },
  }
}

function imageSharedMemory(child: MainImage): ArrayBufferLike | undefined {
  return child.group?.group.buffer() ?? child.sharedGuest?.memory?.buffer
}

/** Pre-launch hint allowing cold main-spare overlap during root adoption. */
export interface ColdMainSpareHint {
  readonly executable: string
  readonly cwd?: string
  readonly graphics?: boolean
}

/**
 * Overlap a clean built-in Preview 1 spare boot with cold root adoption when the caller's target
 * can still take the spare at launch time. Never throws into adoption.
 */
export function maybeFillColdMainSpare(
  hint: ColdMainSpareHint | undefined,
  options: {
    readonly suspended: boolean
    readonly speculatesMain: boolean
    readonly preview1Worker?: () => WorkerSource
    readonly mayLaunchBuiltinPreview1: (executable: string, cwd?: string) => boolean
    readonly fillMain: (source: WorkerSource) => void
  },
): void {
  if (!hint || hint.graphics) return
  if (options.suspended || !options.speculatesMain || !options.preview1Worker) return
  let source: WorkerSource
  try {
    source = options.preview1Worker()
  } catch {
    return
  }
  if (!isBuiltinPreview1Source(source)) return
  if (!options.mayLaunchBuiltinPreview1(hint.executable, hint.cwd)) return
  options.fillMain(source)
}

function recordInPlaceLaunchBytes(
  child: MainImage,
  options: WorkerLaunchOptions,
  request: Parameters<typeof requestMappedBytes>[0],
): void {
  if (
    !child.builtinPreview1 ||
    child.sharedGuest ||
    child.group ||
    options.graphics ||
    hasHardware(child) ||
    !hasEligibleInPlacePrivateMemory(child.launchMemories)
  ) {
    return
  }
  const record = (child.workerRecord ??= createMainWorkerRecord(child.physicalWorker))
  record.mappedBytes += requestMappedBytes(request)
}

/**
 * True when a main Worker launch is eligible to take or refill the runtime's single expiring
 * clean built-in main Worker spare. Excludes custom Worker sources, non-built-in launchers,
 * memory groups, shared-memory guests, graphics and hardware grants, and runtimes with exposed services.
 */
export function isMainSpareEligible(
  options: WorkerLaunchOptions,
  sharedGuest: unknown,
  sharedMemory: unknown,
  canSpeculate: boolean,
  hardware?: Pick<RuntimeChild, "audio" | "media">,
): boolean {
  if (!canSpeculate || (hardware && hasHardware(hardware))) return false
  if (options[preview1Launch] !== true) return false
  if (!isBuiltinPreview1Source(options.worker)) return false
  if (options.memoryGroup || sharedGuest || sharedMemory || options.graphics) return false
  if ("sharedMemory" in options.request && options.request.sharedMemory !== undefined) {
    return false
  }
  return true
}

export interface InPlaceAttachShapesInput {
  readonly hasOwner: boolean
  readonly hasTerminalBudget: boolean
  readonly needsNotifications: boolean
  readonly needsSocketLane: boolean
}

/** Exact buffer shapes constructed during successor `MainImageLauncher.attach()`. */
export function inPlaceAttachShapes(input: InPlaceAttachShapesInput): BufferShape[] {
  const shapes: BufferShape[] = [
    { kind: "fixed-buffer", length: bytes(TERMINAL_OUTPUT_BUFFER_BYTES) },
  ]
  if (!input.hasTerminalBudget) {
    shapes.push({ kind: "fixed-buffer", length: bytes(TERMINAL_ORDER_BYTES) })
  }
  if (input.needsNotifications) {
    shapes.push({ kind: "fixed-buffer", length: bytes(NOTIFICATION_STATE_BYTES) })
  }
  if (input.needsSocketLane) {
    shapes.push({ kind: "fixed-buffer", length: bytes(NET_LANE_BYTES) })
  }
  if (input.hasOwner) {
    shapes.push(
      { kind: "fixed-buffer", length: bytes(OWNER_LANE_BYTES) },
      {
        kind: "growable-buffer",
        initial: OWNER_BODY_INITIAL_BYTES,
        maximum: bytes(OWNER_BODY_MAX_BYTES),
      },
    )
  }
  return shapes
}

// Only the built-in command launcher can transfer the loader's decision across realms.
// Cooperative registrations can even name the same compiled object.
export function supportsContinuation(
  options: WorkerLaunchOptions,
  sharedGuest: boolean,
  context?: Pick<ProcessContext, "module" | "interruptible">,
): boolean {
  return (
    options[preview1Launch] === true &&
    options.request.interruptible === true &&
    preparedContinuations.has(options.request.module) &&
    (!sharedGuest ||
      threadModuleDeclaration(options.request.module)?.initializerGuard !== undefined) &&
    !options.memoryGroup &&
    !options.graphics &&
    (!context || (context.module === options.request.module && context.interruptible))
  )
}

type Source = ConstructorParameters<typeof ProcessImages>

/** One constructor, attachment epoch and publication path for every main Worker. A
 * restoring image has no live context until the supervisor adopts it. */
export class MainImageLauncher {
  constructor(
    private readonly options: Source[0],
    private readonly owners: Source[1],
    private readonly host: ImageHost,
    private readonly images: Pick<
      ProcessImages,
      "socketLanes" | "egress" | "laneProcess" | "lanesStopped" | "handedOut" | "sleep"
    >,
    private readonly lifecycle: {
      hardware(context: ProcessContext): Pick<RuntimeChild, "audio" | "media">
      mapped(child: MainImage): void
      settlePorts(child: RuntimeChild): void
      attached(contextKey: number): void
      launched(pid: number): void
      quiesce(child: RuntimeChild): void | Promise<void>
      trackNotificationHold(
        charge: BufferCharge | undefined,
        relayStopped: Promise<boolean>,
        initiallyExposed: boolean,
      ): NotificationStateHold
      trackImageControls(buffers: readonly SharedArrayBuffer[]): ImageControlHold
    },
  ) {}
  prepareRestore(
    launch: RestoreLaunch,
    admissions: WorkerAdmissions,
    unmap: (main: MainImage) => void,
  ) {
    const { parent, registration, transport } = launch
    const { attempt } = registration
    const request = parent.context.request
    const options = parent.continuation!
    const state = {
      pid: transport.pid,
      parentPid: attempt.parentPid,
      rootPid: attempt.rootPid,
      job: parent.context.job,
    }
    const start = processStartRecord({ ...state, generation: transport.generation, request })
    const admission = admissions.admit(
      transport,
      request.executable,
      filesystemIdentity(transport).laneId,
      options,
      launch.shared,
    )
    const main = this.prepare(transport, state, start, options, admission)
    const { control, posted } = this.attachRestore(unmap, main, options, admission, registration)
    return { main, options, admission, control, posted }
  }
  private attachRestore(
    unmap: (main: MainImage) => void,
    main: MainImage,
    options: WorkerLaunchOptions,
    admission: WorkerAdmission,
    registration: Omit<RestoreRegistration, "control">,
  ) {
    try {
      const control = this.options.reservations.buffer("control", {
        kind: "fixed-buffer",
        length: bytes(Int32Array.BYTES_PER_ELEMENT),
      })
      main.threadPark!.retainControl(this.options.reservations.charge("control", control))
      const posted = this.attach(main, options, admission, { ...registration, control })
      if (!main.ownerImage) throw new Error("restore registration refused")
      return { control, posted }
    } catch (error) {
      admission.attachHeadroom?.release()
      admission.ticket.abort()
      if (main.sharedGuest) abandonSharedGuest(this.owners.sharedGuests, main.sharedGuest)
      unmap(main)
      main.threadPark!.abortUnposted()
      main.imageControls?.releaseUnposted()
      main.imageControls = undefined
      main.output?.retire()
      this.owners.terminalOutputs.service(main.identity.rootPid)
      main.settleOutput?.(true)
      main.settleOutput = undefined
      main.notificationHold?.abortUnposted()
      main.notificationHold = undefined
      void main.notifications?.dispose()
      this.owners.pipeReturns.workerExited(main.physicalWorker, true)
      throw error
    }
  }

  prepare(
    transport: WorkerProcessTransport,
    state: Pick<RuntimeChild["identity"], "pid" | "parentPid" | "rootPid" | "job">,
    start: ProcessStartRecord,
    options: WorkerLaunchOptions,
    admission: WorkerAdmission,
    context?: ProcessContext,
    filesystem = filesystemIdentity(transport),
  ) {
    const { ticket, sharedGuest, buffers } = admission
    const { memory, claim, execCompletion, threadPark } = buffers
    const imageControls = this.lifecycle.trackImageControls([
      memory.buffer,
      claim.buffer,
      execCompletion,
    ])
    try {
      return this.prepareTracked(
        transport,
        state,
        start,
        options,
        admission,
        context,
        filesystem,
        imageControls,
      )
    } catch (error) {
      admission.attachHeadroom?.release()
      ticket.abort()
      imageControls.releaseUnposted()
      threadPark.abortUnposted()
      if (sharedGuest) abandonSharedGuest(this.owners.sharedGuests, sharedGuest)
      throw error
    }
  }

  private prepareTracked(
    transport: WorkerProcessTransport,
    state: Pick<RuntimeChild["identity"], "pid" | "parentPid" | "rootPid" | "job">,
    start: ProcessStartRecord,
    options: WorkerLaunchOptions,
    admission: WorkerAdmission,
    context: ProcessContext | undefined,
    filesystem: FilesystemIdentity,
    imageControls: ImageControlHold,
  ) {
    const { ticket, sharedGuest, buffers } = admission
    const { memory, claim, threadPark } = buffers
    const stopUnwindMs = this.host.continuationHooks?.()?.stopUnwindMs
    const workerImage = new WorkerImage(start, memory, claim, context?.outcome, this.owners.pipes, {
      ...(stopUnwindMs !== undefined ? { stopUnwindMs } : {}),
      releasesLost: () => {
        if (liveImage(child)) return lostImageReleases(this.host, child, MAIN_THREAD_ID)
        this.host.report(
          new Error(
            `process ${transport.pid} stopped inside its lane's pipe or terminal releases; their ring ` +
              "references wait for the process's endpoint revocation at exit, and a terminal hold " +
              "ends with the replaced image's owner epoch",
          ),
        )
      },
    })
    const declaredMemories = moduleMemoryDeclarations(options.request.module)
    const launchMemories =
      declaredMemories && options.memories?.length
        ? declaredMemories.concat(options.memories)
        : declaredMemories
    const child: MainImage = {
      generation: transport.generation,
      transport,
      launch: {},
      start,
      ticket,
      builtinPreview1: options[preview1Launch] === true && isBuiltinPreview1Source(options.worker),
      ...(launchMemories ? { launchMemories } : {}),
      memory,
      identity: {
        pid: state.pid,
        parentPid: state.parentPid,
        rootPid: state.rootPid,
        job: state.job,
        directory: workerProcessDirectoryId(transport),
      },
      directoryToken: {},
      physicalWorker: {},
      filesystem,
      context,
      workerImage,
      threadPark,
      imageControls,
      acknowledged: false,
      failed: false,
      stopped: false,
      cleanup: options.cleanup,
      network: options.network,
      graphics: options.graphics,
      wake: options.wake,
      ...(options.executableName ? { executableName: options.executableName } : {}),
      ...(sharedGuest ? { sharedGuest } : {}),
    }
    this.lifecycle.mapped(child)
    return child
  }
  attach(
    child: MainImage,
    options: WorkerLaunchOptions,
    admission: WorkerAdmission,
    restore?: RestoreRegistration,
  ) {
    const run = () => {
      const fs = this.options.filesystem
      const tracked = this.owners.terminalOutputs.openTracked(child.identity.rootPid)
      admission.inPlace?.releaseTerminalBudget()
      child.output = tracked.reader
      child.settleOutput = tracked.settle
      this.attachNotifications(child, options)
      const attachments = this.mainImageAttachments(child, options, admission.buffers, restore)
      child.attachments = attachments
      if (
        !hasHardware(child) &&
        supportsContinuation(options, Boolean(child.sharedGuest), child.context)
      ) {
        child.continuation = options
        child.continuationPin = pinContinuationImage(options.request.module)
      }
      // Only now is it known whether the image holds hardware, which no sleep can keep.
      if (
        child.sleepWake ||
        (this.options.processesPrivate?.() &&
          fs.exitSpawned &&
          canSleepImage(child) &&
          this.images.sleep.ready)
      ) {
        child.sleep = sleepControls(
          this.options.reservations,
          admission.buffers.threadPark,
          this.options.idleSleepTimeoutMs,
        )
      }
      return attachments.attach(MAIN_THREAD)
    }
    return admission.attachHeadroom ? admission.attachHeadroom.consume(run) : run()
  }

  /** Keeps the relay of the running programs, if there is one, until the result is called. */
  holdRelay(): (() => Promise<void>) | undefined {
    return holdNotificationRelay(this.options.notificationWorker)
  }

  /** Keeps the relay until the result is called, and starts one if none runs. */
  startRelay(): () => Promise<void> {
    return startNotificationRelay(this.options.notificationWorker)
  }

  /** Settles once a relay that stopped has left its Worker slot. Undefined if none has to. */
  leavingRelay(): Promise<void> | undefined {
    return leavingNotificationRelay(this.options.notificationWorker)
  }

  private attachNotifications(child: MainImage, options: WorkerLaunchOptions): void {
    const notification = options.notificationWorker ?? this.options.notificationWorker
    if (notification === undefined && !options[preview1Launch]) return
    const exposed =
      this.options.processesPrivate?.() === false ||
      !isBuiltinNotificationSource(serviceWorkerSource(RuntimeService.Notification, notification))
    let stateBuffer: SharedArrayBuffer | undefined
    const allocateState = (length: number): SharedArrayBuffer => {
      stateBuffer = this.options.reservations.buffer("control", {
        kind: "fixed-buffer",
        length: bytes(length),
      })
      return stateBuffer
    }
    let bridge: NotificationBridge
    try {
      bridge = createNotificationBridge(notification, allocateState)
    } catch (error) {
      if (stateBuffer && !exposed) this.options.reservations.release("control", stateBuffer)
      throw error
    }
    child.notifications = bridge
    const allocated = bridge.connection.state.buffer as SharedArrayBuffer
    const stateCharge = this.options.reservations.charge("control", allocated)
    child.notificationHold = this.lifecycle.trackNotificationHold(
      stateCharge,
      bridge.relayStopped,
      exposed,
    )
  }

  construct(
    child: MainImage,
    options: WorkerLaunchOptions,
    preloaded?: PreloadedImage,
    acquired?: PreparedWorker | Worker,
    inPlace?: InPlaceHandoff,
  ) {
    const prepared = this.resolvePreparedWorker(child, options, preloaded, acquired, inPlace)
    child.workerImage!.construct(
      this.owners.workers,
      options.worker,
      () => {
        this.lifecycle.launched(child.identity.pid)
        return child.ticket!.launched()
      },
      options.graphics,
      (error) => this.host.report(error),
      prepared,
    )
  }

  private resolvePreparedWorker(
    child: MainImage,
    options: WorkerLaunchOptions,
    preloaded: PreloadedImage | undefined,
    acquired: PreparedWorker | Worker | undefined,
    inPlace: InPlaceHandoff | undefined,
  ): PreparedWorker | Worker | undefined {
    const claimed = inPlace?.claimIdle()
    if (claimed) {
      child.workerRecord = claimed.workerRecord
      child.physicalWorker = claimed.workerRecord.physicalKey
      return claimed.prepared
    }
    if (preloaded) return preloaded.handOver()
    if (acquired) return acquired
    if (
      !isMainSpareEligible(
        options,
        child.sharedGuest,
        undefined,
        this.owners.workers.speculatesMain,
        child,
      )
    ) {
      return undefined
    }
    return this.owners.workers.takePrepared(options.worker)
  }

  publish(
    child: MainImage,
    options: WorkerLaunchOptions,
    admission: WorkerAdmission,
    posted: PostedAttachments,
    events: Parameters<WorkerImage["publish"]>[3],
    operations?: GuestOperationBinding,
    restore?: RestoreSource,
  ) {
    const { memory, claim, execCompletion, threadPark } = admission.buffers
    const { transport, context, sharedGuest, filesystem } = child
    const processOwner = (posted[AttachmentName.OWNER] as OwnerRegistration | undefined)?.channel
    const fsConnection = posted[AttachmentName.FS] as FilesystemConnection
    const records = { filesystem: fsConnection, runtimeProcess: bootstrapTransport(child) }
    const capabilities = context
      ? claimBootstrapCapabilities(claim.buffer, {
          ...records,
          outcome: serializeOutcome(context.outcome),
        })
      : claimImageCapabilities(claim.buffer, records)
    const executable = context?.request.executable ?? child.start.executable
    const qualified = child.continuation && processOwner
    const hooks = qualified && this.host.continuationHooks?.()
    const probe = hooks
      ? probeFork(hooks, this.options.reservations, child.workerImage!, threadPark, events)
      : undefined
    const continuation = qualified
      ? this.buildContinuationRequest(child, options, executable, admission, restore, probe)
      : undefined
    const request = {
      ...options.request,
      ...child.sleep?.request,
      ...(processOwner ? { processOwner } : {}),
      continuation,
      hostIdentity: this.owners.hostIdentity,
      bootEpochNs: this.owners.bootEpochNs,
      memoryObservation: memory.buffer,
      execCompletion,
      controlGrant: admission.ticket.control,
      ...capabilities,
      observation: context?.observation,
      notifications: child.notifications?.connection,
      terminalOutput: child.output!.connection,
      network: options.network?.connection,
      socketLane: this.images.socketLanes.connectionOf(child.socketLane),
      parkLane: posted[AttachmentName.PARK] as SharedArrayBuffer,
      copyControl: threadPark.copyControl,
      exitClaimant: sharedGuest?.exitClaimant,
      audio: posted.audio,
      media: posted.media,
      graphics:
        (posted[AttachmentName.GRAPHICS] as GraphicsConnection | undefined) ??
        options.graphics?.connection,
      ...(sharedGuest
        ? { sharedMemory: transferSharedGuest(sharedGuest), threaded: sharedGuest.threaded }
        : {}),
    }
    const group = child.group?.launch()
    if (group) Object.assign(request, { memoryGroup: group.request })
    this.exposeLaunchHardware(child)
    child.workerImage!.publish(request, group, operations, events)
    recordInPlaceLaunchBytes(child, options, request)
    this.registerPublishedPipes(child, fsConnection)
    if (this.options.processesPrivate?.() === false || this.images.handedOut(transport)) {
      child.imageControls?.expose()
    }
    if (sharedGuest?.memory) {
      this.options.filesystem.registerSharedGuestMemory?.(
        filesystem.contextKey,
        sharedGuest.memory,
        sharedGuest.backing,
        threadPark.copyControl,
      )
      if (threadPark.copyControl) threadPark.retain(ThreadParkRecipient.PRODUCER)
      sharedGuest.vfsDetach = async () => {
        let proven = false
        try {
          await this.options.filesystem.detachProducerMemory?.(filesystem.contextKey)
          proven = true
        } finally {
          if (threadPark.copyControl) threadPark.settle(ThreadParkRecipient.PRODUCER, proven)
        }
      }
    }
    this.images.socketLanes.publish(
      child.socketLane,
      child.failed,
      filesystem,
      child.ownerImage,
      this.images.laneProcess(transport.pid, child.generation, options.graphics),
      threadPark,
    )
    if (
      isMainSpareEligible(
        options,
        sharedGuest,
        undefined,
        this.owners.workers.speculatesMain,
        child,
      )
    ) {
      this.owners.workers.fillMain(options.worker)
    }
  }

  private exposeLaunchHardware(child: MainImage): void {
    if (!hasHardware(child)) return
    if (
      !child.builtinPreview1 ||
      this.options.processesPrivate?.() === false ||
      this.images.handedOut(child.transport)
    )
      exposeHardware(child)
  }

  private registerPublishedPipes(child: MainImage, fsConnection: FilesystemConnection): void {
    const rootPid = child.identity.rootPid
    if (fsConnection.attachGeneration !== undefined) {
      this.owners.pipeReturns.laneMapped(
        rootPid,
        fsConnection.laneId,
        fsConnection.attachGeneration,
        child.physicalWorker,
      )
    } else {
      this.owners.pipeReturns.workerRegistered(rootPid, child.physicalWorker)
    }
    const allocIds = inheritedAllocationIds(child.transport.resources, fsConnection.initialPipeMaps)
    if (allocIds.size > 0) {
      this.owners.pipeReturns.workerMappedAllocations(child.physicalWorker, allocIds, rootPid)
    }
  }

  /** Keep a warm module alive through launch, or charge the cold transfer to this image's park. */
  planCompanion(module: WebAssembly.Module): MainCompanionPlan | undefined {
    if (!preparedContinuations.has(module)) return
    const image = continuationImageOf(module)
    if (!image?.lazyOrdinals.length) return
    const warm = this.owners.companions.getCached(module)
    if (warm) return { transferBytes: 0, reserve: () => warm }
    return {
      transferBytes: COMPANION_TRANSFER_BYTES,
      reserve: (park) =>
        new CompanionTransferResponder(this.options.reservations, park, (signal) => {
          const hooks = this.host.continuationHooks?.()
          return this.owners.companions.prepareWhole(module, {
            hook: hooks?.companionSynthesize,
            signal,
            deadlineMs: hooks?.companionDeadlineMs,
          })
        }),
    }
  }

  private buildContinuationRequest(
    child: MainImage,
    options: WorkerLaunchOptions,
    executable: string,
    admission: WorkerAdmission,
    restore: RestoreSource | undefined,
    probe: ReturnType<typeof probeFork> | undefined,
  ) {
    // Restored threaded children cannot refork and receive neither warm nor cold companion fields.
    if (restore?.shared || !child.continuationPin) return { executable, restore, probe }
    const companion =
      admission.companion ??
      this.planCompanion(options.request.module)?.reserve(admission.buffers.threadPark)
    if (!companion) return { executable, restore, probe }
    const lazyOrdinals = child.continuationPin.record.lazyOrdinals
    if (!(companion instanceof CompanionTransferResponder)) {
      return { executable, restore, probe, lazyOrdinals, wholeCompanionModule: companion }
    }
    child.companionResponder = companion
    return { executable, restore, probe, lazyOrdinals, companionTransfer: companion.sab }
  }

  /**
   * The main image's attachments: park lane first (it carries the permit and is posted to every
   * other recipient), then the wait registration, socket lane, filesystem lane and owner area.
   */
  private mainImageAttachments(
    child: MainImage,
    options: WorkerLaunchOptions,
    launch: { readonly preAttachedVfs: boolean },
    restore?: RestoreRegistration,
  ): ThreadAttachmentEpoch {
    const { transport, filesystem } = child
    const park = child.threadPark!
    const report = (error: unknown) => this.host.report(error)
    const wait = waitAttachment(park.sab, () => imageSharedMemory(child), report)
    if (child.sharedGuest) child.sharedGuest.wakeSignalWait = wait.wakeSignal
    const mainProviders: ThreadAttachmentProvider[] = [
      parkAttachment(
        park,
        (view) => this.owners.signals.registerPark(transport.pid, view),
        child.sharedGuest?.threaded,
      ),
      socketAttachment(this.images.socketLanes, () => {
        child.socketLane = this.images.socketLanes.prepare(options, transport, filesystem)
        return child.socketLane
      }),
      filesystemAttachment(
        {
          connect: () => {
            const connection = this.options.filesystem.connect(
              filesystem,
              launch.preAttachedVfs ? undefined : park.vfsHold(),
            )
            if (child.sharedGuest)
              child.sharedGuest.mainAttachGeneration = connection.attachGeneration
            this.lifecycle.attached(filesystem.contextKey)
            return connection
          },
          revoke: () => {
            if (child.sleepDetach) return
            if (liveImage(child)) {
              this.lifecycle.settlePorts(child)
              if (child.replacing)
                return settleExecLane(child, this.options.filesystem.revokeLane!(filesystem))
            } else child.workerImage?.retireUnstarted()
            this.options.filesystem.revoke(filesystem)
            if (liveImage(child)) return this.lifecycle.quiesce(child)
          },
          stopped: (proven) => {
            if (!child.sleepDetach)
              this.images.lanesStopped(transport.pid, { contextKey: filesystem.contextKey }, proven)
          },
        },
        report,
      ),
      ownerAttachment({
        register: () => this.registerOwnerImage(child, transport, filesystem, restore),
        retire: (key) => this.host.retireProcessOwnerImage(key),
        stopped: (key, proven) => this.host.processOwnerImageStopped(key, proven),
        ended: (key) => {
          this.host.processOwnerImageStopSettled(key)
          this.host.notifyExecutionStopped(key)
        },
      }),
      // Revoke lanes before waking supervised waits.
      wait,
    ]
    // Each thread attaches its own lanes; a threaded process's thread component provides them.
    const providers: ThreadAttachmentProvider[] = mainProviders.map((provider) =>
      perThreadAttachment(provider.name, (thread) => {
        if (thread.tid === MAIN_THREAD_ID) return provider
        const threadAttachment = child.sharedGuest?.threadAttachment
        if (!threadAttachment)
          throw new ProcessError(ProcessErrno.AGAIN, "process runs no thread images")
        return threadAttachment(provider.name, thread)
      }),
    )
    // Register graphics directly on the epoch (outside perThreadAttachment) so per-thread
    // revoke/detach only close that thread's port while close(epoch) releases process-owned SABs.
    if (child.sharedGuest?.threaded && options.graphics) {
      providers.push(graphicsAttachment(options.graphics, this.options.reservations))
    }
    // Mint last. The epoch owns rollback even if an earlier provider refuses main.
    if (child.context && options[preview1Launch] === true) {
      Object.assign(child, this.lifecycle.hardware(child.context))
      if (child.audio) providers.push(hardwareAttachment(child.audio, report))
      if (child.media) providers.push(hardwareAttachment(child.media, report))
    }
    return new ThreadAttachmentEpoch(child.generation, providers, report)
  }
  /**
   * The image's own owner port: closed to new claims once the image is revoked. Its settlement
   * is the owner's acknowledgement (`image-settled`), or the owner's exit or fault.
   */
  private registerOwnerImage(
    child: MainImage,
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
    restore?: RestoreRegistration,
  ): OwnerRegistration | undefined {
    const owner = registerOwnerWithThreadPark(child.threadPark, (extra) =>
      this.host.processOwnerImage(transport, filesystem, {
        ...extra,
        exitClaimant: child.sharedGuest?.threaded ? child.sharedGuest.exitClaimant : null,
        ...(child.continuation ? { restore, continuation: true } : {}),
        ...(child.sleepWake ? { sleepWake: child.sleepWake } : {}),
      }),
    )
    if (!owner) return undefined
    child.ownerImage = owner.key
    if (!restore && !child.sleepWake) this.images.egress.acceptImage(owner.key, child.identity.pid)
    return owner
  }
}
