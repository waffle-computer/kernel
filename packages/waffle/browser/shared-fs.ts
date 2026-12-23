import { bindSleepLanes, type SleepBinding } from "./shared-fs-sleep.js"
import { retainOwnerSlots } from "../core/control/owner-slots.js"
import type { CreatorLane } from "../vfs/transport/lane-layout.js"
import type { ExecSelection } from "../vfs/kernel/exec-successor.js"
import type { TaskBinding } from "../vfs/kernel/task-binding.js"
import { KernelEndpointLedger } from "../vfs/worker/kernel-endpoint-ledger.js"
import { ProducerMemoryRegistry } from "../vfs/worker/producer-memory-host.js"
import { MessageChannelConstructor } from "../proc/intrinsics/host.js"
import {
  isEmbedderKernel,
  runtimeKernelWorker,
  type DirectoryHandleLease,
  type RemoveCondition,
  type ResolvedEntry,
  type SharedFilesystemOptions,
  SharedFilesystemStatus,
  type StatOptions,
  type SharedFilesystemState,
  type SharedFilesystemStateObserver,
} from "./shared-fs-state.js"
import { unixNowNs } from "../core/control/boot-clock.js"
import { stampTtyTableBootTimeOnce } from "../core/tty-table-boot.js"
import { RECHECK_MS } from "../core/lifetime.js"
import { ExitDeadline } from "./exit-deadline.js"
import {
  AuthorityLanePool,
  isCleanAttachRefusal,
  SharedFsParkRegistry,
  ShutdownDeadlineTracker,
  type ShutdownClock,
  SiblingLaneMap,
} from "../vfs/worker/park-registry.js"
import { ECANCELED } from "../core/control/errno.js"
import { FilesystemError, type FileHandle } from "../core/filesystem.js"
import {
  ContextLaneCharges,
  FilesystemBuffers,
  SharedFsEventCoordinator,
  SharedFsSuccessorLanes,
  StagedGuestLanes,
  chargeContext,
  ownCells,
  type ChargedLanes,
  type SharedFilesystemCoreBackings,
} from "./shared-fs-lanes.js"
import { bytes, type RuntimeReservations } from "../memory/reservations.js"
import type { SlabPoolClock } from "../memory/slab-pool.js"
import { REVOCATION_WORD, RevocationState } from "../core/shared-fs-cells.js"
import { encodeBytePath, parseBytePath } from "../vfs/bytes.js"
import { Errno, isVfsErrnoError } from "../vfs/errno.js"
import type {
  MountManager,
  OperationId,
  ReconcileResult,
  RootedFilesystem,
  RuntimeViewGrants,
} from "../vfs/public/types.js"
import {
  VFS_LANE_BYTES,
  allocateVfsIdentity,
  beginLaneAttach,
  createSiblingVfsIdentity,
  getVfsDescriptor,
  isVfsIdentityRevoked,
  laneTargetGeneration,
  reapVfsIdentity,
  revokeVfsIdentity,
  waitForVfsQuiescence,
  wakeVfsLaneLost,
  type DurableWriteReceipt,
  type FilesystemWatchHandle,
  type FilesystemWatchOptions,
  type LaneAllocator,
  type ReadFileOptions,
  RuntimeStartupStage,
  type RuntimeStartupObserver,
  type VfsConnection,
  type VfsDescriptor,
  type VfsIdentity,
  type WriteFileOptions,
} from "../vfs/runtime-bridge.js"
import {
  type ContextKey,
  type BytePath,
  type ContentVersion,
  type ExecutableCwdContext,
  type FileIdentity,
  type RootOptions,
  type SyncResult,
  type VolumeId,
  StorageBackend,
  type PendingHandler,
} from "../vfs/types.js"
import type { ImageRecord } from "../vfs/kernel/image-record.js"
import { runtimeOpfsIoHost, type OpfsOwner } from "../vfs/diskfs/opfs-io-host.js"
import { DEFAULT_HANDOFF_TIMEOUT_MS } from "../vfs/diskfs/opfs-messages.js"
import { StorageCallCounts } from "../vfs/shared/storage-call-counts.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import type { PageLifecycle, StorageParkParticipant } from "../vfs/ownership/page-lifecycle.js"
import {
  kernelInitSent,
  VfsWorkerHostClient,
  type KernelEndpointServer,
  type SignalfdMaskHandler,
} from "../vfs/worker/host-client.js"
import {
  ReplySendError,
  type Entry,
  type FileMatchResult,
  type HostAcquiredExecutableLease,
  type HostExecutableProbe,
  type HostFileIdentityRevision,
} from "../vfs/worker/protocol.js"
import type {
  ParkKernelHold,
  SpawnLane,
  SpawnedFilesystem,
  StagedSuccessor,
  ReservedSuccessor,
} from "./process-broker/contracts.js"
import { createModuleWorker, RuntimeService, serviceWorkerSource } from "./worker/source.js"
import {
  HostPathWriteQueue,
  type ConditionalFileMatchOptions,
  type HostWriteObserver,
  type MatchFileContentOptions,
} from "../vfs/worker/host-write-queue.js"
import {
  FilesystemStartupStopError,
  abandonedStartupError,
  attachSocketScopeOnHost,
  attemptStop,
  createReadFilesSurface,
  createWatchHandle,
  initProcessCwdOnHost,
  kernelMounts,
  listFilesOnHost,
  lookupPathOnHost,
  mkdirpOnHost,
  movePathOnHost,
  type ReadFilesSurface,
  normalizeError,
  openDirectoryHandleOnHost,
  readFileOnHost,
  removePathOnHost,
  reportFailure,
  resolvePathOnHost,
  resolveStorageKind,
  statFileOnHost,
  stopAfterFailure,
  timeoutOption,
  type PathStat,
} from "../vfs/worker/shared-fs-helpers.js"
export { FilesystemStartupStopError }
import { chmodOnHost } from "../vfs/worker/write-file-options.js"
import { rootMachineId } from "../core/synthetic-files.js"
import { resolveAmbientTimeZone, validateExplicitTimeZone } from "../core/tz/index.js"

import type {
  LazyPathMaterializer,
  LazyPathRegistration,
  LazyPathSpec,
} from "../vfs/transport/kernel-lazy-paths.js"
export type { LazyPathMaterializer, LazyPathRegistration, LazyPathSpec }
export type { PathStat, StorageKind } from "../vfs/worker/shared-fs-helpers.js"
export { isEmbedderKernel, runtimeKernelWorker, type SharedFilesystemOptions }
export type { Entry, EntryMetadata } from "../vfs/worker/protocol.js"

export {
  type DirectoryHandleLease,
  type RemoveCondition,
  type ResolvedEntry,
  SharedFilesystemStatus,
  type StatOptions,
  type SharedFilesystemState,
  type SharedFilesystemStateObserver,
} from "./shared-fs-state.js"

const textDecoder = new TextDecoder()

/** Docker's `stop` default: a graceful stop gets this long before the forced one. */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000

/**
 * How long a caller of `dispose()` waits for the kernel's exit proof once its stop is requested.
 * It bounds only that caller's wait, measured in elapsed time because it limits how long an
 * active page asks its caller to wait: the proof is still checked afterwards, a late proof
 * finishes the cleanup, and a later `dispose()` joins it again with a fresh bound.
 */
const KERNEL_EXIT_WAIT_MS = 3 * RECHECK_MS

// A kernel without exit proof may still map the runtime's lanes after native termination.
const unprovenKernelStops = new Set<SharedFilesystem>()

/** Test-only strategies for one `SharedFilesystem` construction; resolved once and cleared. */
export interface SharedFilesystemStrategies {
  readonly poolClock?: SlabPoolClock
  readonly shutdownClock?: ShutdownClock
  /** Loads the page's lifecycle controller in place of the runtime's own import. */
  readonly importPageLifecycle?: ImportPageLifecycle
}

type ImportPageLifecycle = () => Promise<{
  pageLifecycle(): Pick<PageLifecycle, "watch">
}>
const importPageLifecycle: ImportPageLifecycle = () => import("../vfs/ownership/page-lifecycle.js")

const filesystemStrategies = new WeakMap<SharedFilesystemOptions, SharedFilesystemStrategies>()

function takeFilesystemStrategies(
  options: SharedFilesystemOptions,
): SharedFilesystemStrategies | undefined {
  const strategies = filesystemStrategies.get(options)
  filesystemStrategies.delete(options)
  return strategies
}

/** Builds a `SharedFilesystem` with injected test strategies without expanding public options. */
export function createSharedFilesystemWith(
  options: SharedFilesystemOptions,
  strategies: SharedFilesystemStrategies,
  reservations?: RuntimeReservations,
  embedderKernel = false,
): SharedFilesystem {
  filesystemStrategies.set(options, strategies)
  try {
    return new SharedFilesystem(options, undefined, reservations, embedderKernel)
  } finally {
    filesystemStrategies.delete(options)
  }
}

/**
 * Page-side async filesystem façade backed by the authoritative `VfsKernelWorker`.
 * Owns no filesystem tree on the main thread; every mutation and guest lane routes
 * through the single kernel owner worker.
 */
export class SharedFilesystem {
  /** The storage the root actually opened on, once `ready()` resolves. */
  get vfs(): VfsDescriptor {
    return this.descriptor
  }
  private descriptor: VfsDescriptor
  readonly host: VfsWorkerHostClient
  readonly readFiles: ReadFilesSurface
  readonly producerMemories = new ProducerMemoryRegistry()
  readonly rootIdentity: VfsIdentity
  readonly machineId: string | undefined
  readonly timezone: string
  /** Spec §12 mount manager over the kernel Worker's namespace. */
  readonly mounts: MountManager
  ownershipLost = false
  /** The process owner's authority lanes, woken on loss; each stays until its fence proves it gone. */
  private readonly authorityLanes: AuthorityLanePool
  /**
   * Called once when the runtime loses its workspaces, with why. A loss during startup calls it
   * before `ready()` rejects. A listener set after the loss is not called; read `ownershipLost`.
   */
  onOwnershipLost?: (loss: OwnerLoss) => void
  onStateChange?: SharedFilesystemStateObserver

  /** The identity counter, runtime revocation, and event-notify slots. */
  private readonly allocator: SharedArrayBuffer
  private readonly coreBackings: SharedFilesystemCoreBackings
  /** Their ledger charges. Every Worker given an identity maps all three. */
  private readonly filesystemBuffers: FilesystemBuffers
  private readonly ownerEpoch = 1
  private readonly readyPromise: Promise<void>
  private readonly publicReady: Promise<void>
  /** Settles a startup the kernel never answered, once disposal is done waiting on it. */
  private readonly abandonStartup: (reason: unknown) => void
  /** Set only when the ownership signal itself abandoned the opening startup, with its reason. */
  private abandonment: { readonly reason: unknown } | undefined
  private readonly opfsIo: OpfsOwner
  private readonly kernelWorker: Worker
  private readonly activeWatches = new Set<() => void>()
  /** Primary lanes attached through `connect` or `reserveSuccessor`, keyed by lane id. */
  private readonly lanes = new Map<number, VfsIdentity>()
  /** Per-image park lane holds and owner-loss listeners. */
  private readonly parks = new SharedFsParkRegistry()
  private readonly staged = new StagedGuestLanes()
  /** Thread lanes per process, keyed by lane id (callers pass copies, never the original). */
  private readonly siblingLanes = new SiblingLaneMap()
  /** Admitted host operations; `drain` joins them and sealing refuses new ones. */
  private readonly admitted = new Set<Promise<unknown>>()
  private readonly hostOps: HostPathWriteQueue
  /**
   * Each pipe the kernel maps to relay or release a ring it holds, by pipe id. The page keeps its
   * buffers reachable, so their charges stay, until the kernel unmaps the pipe or its stop is
   * proven; an unproven stop keeps this whole filesystem, and so them, reachable.
   */
  private kernelEndpoints: KernelEndpointLedger | undefined
  /**
   * Reserves each 68 KiB lane against the runtime's shared-memory ledger before it exists. The
   * reservation is held for as long as the page can reach the lane, so a retired lane that this
   * facade forgets returns its bytes, and a refused one never allocates. A standalone facade has
   * no ledger and lets the bridge allocate.
   */
  private readonly allocateLane: LaneAllocator | undefined
  private readonly allocateAuthorityLane: LaneAllocator | undefined
  private readonly releaseAuthorityLane: ((sab: SharedArrayBuffer) => void) | undefined
  private readonly sleepBinding: SleepBinding
  private readonly reservations: RuntimeReservations | undefined
  /** Rolled-back lanes and slot tables kept for reuse (owned here and shared with `successors`). */
  private readonly spareLanes: SharedArrayBuffer[] = []
  private readonly spareSlotTables: SharedArrayBuffer[] = []
  /** Spare-lane pool and transactional `exec`/`spawn` successor lane manager. */
  private readonly successors: SharedFsSuccessorLanes
  /**
   * Ledger lane charges by context, with the kernel's release of that context once one was asked
   * for. `releaseLanes` returns them once those Workers have physically stopped and the kernel
   * let go.
   */
  private readonly charges = new ContextLaneCharges()
  private disposalShutdown?:
    | { readonly failed: false }
    | { readonly failed: true; readonly error: unknown }
  private kernelStopFailed = false
  /**
   * The embedder supplied the kernel Worker through the runtime's `workers.fs`: every lane posted
   * to it leaves the runtime. A `worker` source alone does not say so; tests serve our own kernel.
   */
  private readonly embedderKernel: boolean
  private _state: SharedFilesystemState = Object.freeze({ status: SharedFilesystemStatus.Opening })
  private disposed = false
  private sealed = false
  /** The kernel's exit is proven and the OPFS Worker has stopped. */
  private kernelStopped = false
  /** The kernel's exit proof, once its native stop succeeded; it alone finishes the stop. */
  private kernelExit?: Promise<void>
  /** In-flight OPFS I/O exit proof waiting to invoke `stopKernel()`; cleared on settlement. */
  private opfsStopAttempt?: Promise<void>
  /** True once OPFS I/O exit proof rejected; keeps the kernel and its workspace lock alive (#911). */
  private opfsStopUnproven = false
  /** Bounds each caller's wait on the kernel's exit proof; see `boundedByKernelExit`. */
  private readonly exitDeadline = new ExitDeadline(
    KERNEL_EXIT_WAIT_MS,
    "Kernel Worker exit is unproven",
  )
  private readonly kernelRetirement = Promise.withResolvers<void>()
  /**
   * The kernel refused startup. The host client is fenced with the startup error: nothing the
   * kernel was asked can still settle, and only its shutdown can be asked for. Not proof that
   * the kernel Worker stopped.
   */
  private startupFenced = false
  private fatal: Error | undefined
  private disposal: Promise<void> | undefined
  private readonly shutdownTracker: ShutdownDeadlineTracker
  /** Disposal began: from then on, the kernel must keep answering what waits on it. */
  private shuttingDown = false
  /** The runtime's boot: guest clocks, `/proc` and the devfs and TTY-table stamps count from it. */
  readonly bootEpochNs = unixNowNs()
  private readonly stampedTtyTables = new WeakSet<SharedArrayBuffer>()
  /** Process directories the kernel maps for `/proc`, by root. */
  private readonly processDirectories = new Map<number, SharedArrayBuffer>()
  /** Event, signalfd, and lazy 96 KiB socket-epoll bridge coordinator. */
  private readonly eventBridges?: SharedFsEventCoordinator
  /** Ends this filesystem's page lifecycle registration, with the loss that ended it, if any. */
  private leaveLifecycle: ((loss?: OwnerLoss) => void) | undefined
  /** Set once the filesystem stops hearing page lifecycle changes, for good. */
  private leftLifecycle = false
  /** Holds the open until the filesystem joined the page lifecycle, or left it for good. */
  private readonly lifecycleJoin: ReturnType<typeof Promise.withResolvers<void>> | undefined

  /**
   * `lifecycle` replaces the page's own lifecycle controller, which a filesystem with a
   * persistent OPFS root loads on its first use. If construction throws before returning an
   * instance, `observeStartupStop` reports the whole cleanup or its terminal synchronous failure.
   */
  constructor(
    options: SharedFilesystemOptions = {},
    onStartupStage?: RuntimeStartupObserver,
    reservations?: RuntimeReservations,
    embedderKernel = false,
    lifecycle?: Pick<PageLifecycle, "watch">,
    private readonly observeStartupStop?: (
      result: Promise<void> | FilesystemStartupStopError,
    ) => void,
    reclaimWorkerSlot?: () => Promise<boolean>,
  ) {
    const strategies = takeFilesystemStrategies(options)
    const storage = resolveStorageKind(options.storage, options.mounts)
    const ownership = options.workspaceOwnership
    const onBusy = ownership?.onBusy ?? options.onBusy
    const handoffTimeoutMs = timeoutOption(
      "handoffTimeoutMs",
      ownership?.handoffTimeoutMs,
      DEFAULT_HANDOFF_TIMEOUT_MS,
    )
    // Read once, before any Worker exists: a getter that throws then owns nothing to stop.
    const ownershipSignal = ownership?.signal
    const workerSource = options.worker
    const opfsSource = options.opfsIo
    const storageCalls = new StorageCallCounts(
      reservations,
      isEmbedderKernel(opfsSource ?? workerSource),
    )
    this.shutdownTracker = new ShutdownDeadlineTracker(
      timeoutOption("shutdownTimeoutMs", options.shutdownTimeoutMs, DEFAULT_SHUTDOWN_TIMEOUT_MS),
      () => storageCalls.total(),
      strategies?.shutdownClock,
    )
    this.reservations = reservations
    this.allocateLane = reservations
      ? () =>
          this.successors.takeSpareLane() ??
          reservations.buffer("filesystem-root", {
            kind: "fixed-buffer",
            length: bytes(VFS_LANE_BYTES),
          })
      : undefined
    // The process owner maps its authority lane like its other backings: an owner whose exit is
    // unproven keeps the charge past runtime disposal, until a late proof returns it.
    this.allocateAuthorityLane = reservations
      ? () =>
          reservations.buffer("control", { kind: "fixed-buffer", length: bytes(VFS_LANE_BYTES) })
      : undefined
    this.releaseAuthorityLane = reservations
      ? (sab) => reservations.release("control", sab)
      : undefined
    const rootIsDiskfs = options.mounts
      ? options.mounts.some((spec) => {
          if (spec.type !== "diskfs") return false
          const parsed = parseBytePath(encodeBytePath(spec.at))
          return parsed.absolute && parsed.components.length === 0
        })
      : storage === StorageBackend.OPFS
    this.machineId = rootMachineId(options.machineId, rootIsDiskfs)
    this.timezone =
      options.timezone !== undefined
        ? validateExplicitTimeZone(options.timezone)
        : resolveAmbientTimeZone()
    this.embedderKernel = embedderKernel
    this.onStateChange = options.onStateChange
    this.descriptor = getVfsDescriptor(storage)
    const workspace = options.name ?? "waffle-workspace"
    // Allocate every backing before any Worker exists, so a failed allocation owns no Worker,
    // and return what was charged: nothing received it.
    const opfsIo = runtimeOpfsIoHost.owner({
      worker: workerSource,
      opfsIo: opfsSource,
      storageCalls,
      ...(reclaimWorkerSlot ? { reclaimWorkerSlot } : {}),
    })
    let mounts: ReturnType<typeof kernelMounts>
    // The init view goes directly to this source, even for callers outside createRuntime
    // that never hand out process lanes. Classify the same source we actually start.
    const buffers = new FilesystemBuffers(reservations, isEmbedderKernel(workerSource))
    this.filesystemBuffers = buffers
    this.successors = new SharedFsSuccessorLanes({
      reservations,
      hasLaneAllocator: this.allocateLane !== undefined,
      spareLanes: this.spareLanes,
      spareSlotTables: this.spareSlotTables,
      poolClock: strategies?.poolClock,
      lanes: this.lanes,
      staged: this.staged,
      charges: this.charges,
      parks: this.parks,
      host: () => this.host,
      isDisposed: () => this.disposed,
      isKernelStopped: () => this.kernelStopped,
      isOwnershipLost: () => this.ownershipLost,
      rootOf: (contextKey) => this.kernelEndpoints?.rootOf(contextKey),
      chargeLane: (identity) => this.chargeLane(identity),
      exposeProcess: (contextKey) => this.exposeProcess(contextKey),
      postingPark: (contextKey, laneId, park) => this.postingPark(contextKey, laneId, park),
      postingLane: (identity) => this.postingLane(identity),
      unproven: () => this.filesystemBuffers.unproven(),
      exitSpawned: (contextKey, retiresChildContextKey) =>
        this.exitSpawned(contextKey, retiresChildContextKey),
      releaseLanes: (identity) => this.releaseLanes(identity),
      releaseChargeOnKernel: (charged, refund) => this.releaseChargeOnKernel(charged, refund),
      track: (pending) => this.track(pending),
    })
    try {
      this.coreBackings = buffers.createCoreBackings()
      this.allocator = this.coreBackings.allocator
      this.rootIdentity = this.mintIdentity()
      this.sleepBinding = {
        detach: (identity, unmapped) =>
          this.track(this.successors.sleep.detach(identity, unmapped)),
        attach: (dormant, wakeEpoch, park) =>
          this.track(this.successors.sleep.attach(this.rootIdentity, dormant, wakeEpoch, park)),
      }
      mounts = opfsIo.prepare(kernelMounts(options.mounts, storage, workspace))
    } catch (error) {
      buffers.releaseUnpublished()
      stopAfterFailure(error, () => opfsIo.stop(false), observeStartupStop)
      throw error
    }
    this.opfsIo = opfsIo
    let worker: Worker
    try {
      worker = createModuleWorker(serviceWorkerSource(RuntimeService.Filesystem, workerSource))
    } catch (error) {
      buffers.releaseUnpublished()
      stopAfterFailure(error, () => opfsIo.stop(false), observeStartupStop)
      throw error
    }
    this.kernelWorker = worker
    const { client, ready } = this.startupStep(() =>
      VfsWorkerHostClient.createForOwner(
        {
          mounts,
          bootEpochNs: this.bootEpochNs,
          timezone: this.timezone,
          eventNotify: this.coreBackings.eventNotify,
          ...(options.filesystemBudget?.tmpfsBytes !== undefined
            ? { tmpfsBytes: options.filesystemBudget.tmpfsBytes }
            : {}),
          ...buffers.kernelMemory(),
          ...(onBusy !== undefined ? { onBusy } : {}),
          ...(ownership?.reloadGraceMs !== undefined
            ? { reloadGraceMs: ownership.reloadGraceMs }
            : {}),
          handoffTimeoutMs,
        },
        worker,
        undefined,
        opfsIo,
      ),
    )
    this.host = client
    this.eventBridges = new SharedFsEventCoordinator(
      client,
      () => this.readyPromise,
      (l) => this.onKernelStopped(l),
      reservations,
      isEmbedderKernel(workerSource),
    )
    client.onCompletePublication = async (workspace) => {
      const { OpfsWorkspaceCatalog, readOpfsCatalogSlots, withOriginCatalogLock } =
        await import("../vfs/diskfs/workspace-catalog.js")
      const catalog = new OpfsWorkspaceCatalog({
        readSlots: readOpfsCatalogSlots,
        retirePending: () => this.opfsIo.retirePendingCatalog(),
        withCatalogLock: withOriginCatalogLock,
        withWriter: (run) => this.opfsIo.withCatalogWorker(run),
      })
      return (await catalog.ensureDurablePublication(workspace)) !== undefined
    }
    // A startup step that throws below stops the kernel, which settles `init` with nothing left
    // to observe it; otherwise `readyPromise` reports that outcome.
    ready.catch(() => {})
    client.onFatal = (error, reason) => this.failOwner(error, reason)
    client.onStartupStage = (event) =>
      onStartupStage?.(event.stage, "detail" in event ? event.detail : undefined)
    client.setProducerMemoryHandler(
      this.producerMemories.bindHost(
        (contextKey) => client.detachProducerMemory(contextKey),
        () => this.kernelStopped,
      ),
    )
    this.mounts = {
      list: () => client.mounts.list(),
      mount: (spec) => this.admit(() => client.mounts.mount(spec)),
      bind: (source, at, bindOptions) =>
        this.admit(() => client.mounts.bind(source, at, bindOptions)),
      unmount: (id, unmountOptions) => this.admit(() => client.mounts.unmount(id, unmountOptions)),
    }
    const abortStartup = () => {
      // Construction aborts: nothing will own this client's readiness or its exit watch.
      ready.catch(() => {})
      client.stopExitWatch()
    }
    this.startupStep(() => onStartupStage?.(RuntimeStartupStage.Opening), abortStartup)
    const abandoned = Promise.withResolvers<never>()
    this.abandonStartup = abandoned.reject
    const failed = (err: unknown): never => {
      // `failed` is the last stage: a kernel report still on its way is dropped.
      client.onStartupStage = undefined
      const abandonment = this.abandonment
      const mapped = abandonment
        ? abandonedStartupError(abandonment.reason)
        : normalizeError(err, this.vfs.implementation)
      this.fatal = mapped
      const published = this._state.status !== SharedFilesystemStatus.Disposed
      if (published)
        this._state = Object.freeze({ status: SharedFilesystemStatus.Failed, error: mapped })
      // A disposal in flight is awaiting the kernel's answer; it stops the Workers itself.
      if (!this.disposed) this.failStartup(client, err, mapped)
      // Observers run once the state and the fence are final: one may reenter, even dispose.
      if (published) reportFailure(() => this.notifyState())
      reportFailure(() => onStartupStage?.(RuntimeStartupStage.Failed, mapped))
      throw mapped
    }
    if (rootIsDiskfs && !lifecycle) this.lifecycleJoin = Promise.withResolvers<void>()
    const opened = this.lifecycleJoin
      ? Promise.all([ready, this.lifecycleJoin.promise]).then(([answer]) => answer)
      : ready
    this.readyPromise = Promise.race([opened, abandoned.promise]).then(({ rootBackend }) => {
      client.onStartupStage = undefined
      if (rootBackend) this.descriptor = getVfsDescriptor(rootBackend)
      // An ownership signal that abandoned the startup just after the kernel answered still wins.
      if (this.abandonment) failed(this.abandonment.reason)
      if (this.disposed) return
      // Only persistent workspaces take the cross-tab writer lock.
      this.transitionState(
        this.vfs.persistent
          ? { status: SharedFilesystemStatus.Ready, lockGrantedAt: performance.now() }
          : { status: SharedFilesystemStatus.Ready },
      )
      onStartupStage?.(RuntimeStartupStage.Ready)
    }, failed)
    this.readyPromise.catch(() => {})
    this.readFiles = createReadFilesSurface(client, this.readyPromise, (op) => this.admit(op))
    // Only `ready()` rejects with the signal's own reason, whatever value it is. Everything inside
    // the filesystem awaits `readyPromise`, whose rejection is always the startup's Error.
    this.publicReady = this.readyPromise.catch((err: unknown) => {
      throw this.abandonment ? this.abandonment.reason : err
    })
    this.publicReady.catch(() => {})
    this.hostOps = new HostPathWriteQueue({
      host: this.host,
      readyPromise: this.readyPromise,
      admit: (work) => this.admit(work),
      isClosed: () => this.sealed || this.ownershipLost || this.disposed,
    })
    if (ownershipSignal)
      this.startupStep(() => this.abandonStartupOn(ownershipSignal), abortStartup)
    if (rootIsDiskfs)
      this.startupStep(
        () =>
          this.watchLifecycle(
            ownership?.park,
            lifecycle,
            strategies?.importPageLifecycle ?? importPageLifecycle,
          ),
        abortStartup,
      )
    this.authorityLanes = new AuthorityLanePool({
      allocator: this.allocator,
      ownerEpoch: this.ownerEpoch,
      host: this.host,
      embedderKernel: this.embedderKernel,
      reservations: this.reservations,
      allocateAuthorityLane: this.allocateAuthorityLane,
      releaseAuthorityLane: this.releaseAuthorityLane,
      isSealed: () => this.sealed,
      isOwnershipLost: () => this.ownershipLost,
      isLanesHandedOut: () => this.charges.handedOut,
      isKernelStopped: () => this.kernelStopped,
      track: (pending) => this.track(pending),
      onKernelStopped: (listener) => this.onKernelStopped(listener),
    })
  }

  /**
   * A kernel that started, but whose ready reply was lost, is disposed like a ready one: disposal
   * joins it, closes it through its OPFS I/O Worker, then stops the Workers. A kernel that refused
   * startup never answers the requests already posted to it, so they reject with the startup
   * error, and its Workers stop now. A kernel that cannot be stopped still gets its shutdown
   * request at disposal, so it releases its workspace locks.
   */
  private failStartup(client: VfsWorkerHostClient, cause: unknown, mapped: Error): void {
    if (cause instanceof ReplySendError && cause.succeeded) return
    this.startupFenced = true
    this.exitLifecycle()
    client.fence(mapped)
    attemptStop(() => this.stopWorkers())
  }

  /**
   * A startup step after the Workers exist: a throw runs `abort`, then stops them before it
   * escapes.
   */
  private startupStep<T>(step: () => T, abort?: () => void): T {
    try {
      return step()
    } catch (error) {
      abort?.()
      const observe = this.observeStartupStop
      stopAfterFailure(
        error,
        () => this.stopWorkers(),
        observe && this.readyPromise !== undefined
          ? (stop) => observe(this.joinStartupStop(stop))
          : observe,
      )
      // Construction throws with no instance left to retire; report an unproven stop directly.
      if (!this.kernelStopped)
        throw new FilesystemStartupStopError(error, new Error("Kernel Worker exit is unproven"))
      throw error
    }
  }

  /**
   * Once the readiness handlers are installed, a refused init can still retry a throwing stop
   * through failStartup. Join that attempt without requesting another stop or bounding its proof.
   */
  private joinStartupStop(stop: Promise<void> | FilesystemStartupStopError): Promise<void> {
    const attempt = stop instanceof FilesystemStartupStopError ? Promise.reject(stop) : stop
    return attempt.catch(async (failure: unknown) => {
      if (this.kernelStopFailed) await this.readyPromise.catch(() => {})
      // An ownership abort can have taken over cleanup before the init reply.
      if (this.disposal) await this.disposal.catch(() => {})
      if (this.kernelStopped) return
      const retry = this.opfsStopAttempt ?? this.kernelExit
      if (retry) return retry
      throw failure
    })
  }

  /** An aborted startup disposes the filesystem, cancelling a waiting workspace lock. */
  private abandonStartupOn(signal: AbortSignal): void {
    const abandon = () => this.abandonOpening(signal.reason)
    if (signal.aborted) {
      queueMicrotask(abandon)
      return
    }
    signal.addEventListener("abort", abandon, { once: true })
    const detach = () => signal.removeEventListener("abort", abandon)
    this.readyPromise.then(detach, detach)
  }

  /** Settle the opening startup with `reason` and dispose, unless disposal already began. */
  private abandonOpening(reason: unknown): void {
    // A disposal already under way, from the moment its shutdown began, abandoned the startup
    // itself: its outcome stands.
    if (!this.opening()) return
    // Settle the startup with the reason now: the kernel's answer may still arrive first.
    this.abandonment = { reason }
    this.abandonStartup(reason)
    void this.retire().catch(() => {})
  }

  private opening(): boolean {
    return (
      this._state.status === SharedFilesystemStatus.Opening && !this.shuttingDown && !this.disposal
    )
  }

  /**
   * Register with the page lifecycle: park or sync on `hidden`, reattach on `visible`. Storage is
   * not opened without it. A hidden page would keep acknowledged writes in memory, where the
   * browser may drop them, and keep the workspace from other pages, and the page would not learn
   * that the browser cleared its storage.
   */
  private watchLifecycle(
    policy: StorageParkParticipant["policy"],
    lifecycle: Pick<PageLifecycle, "watch"> | undefined,
    load: ImportPageLifecycle,
  ): void {
    const participant: StorageParkParticipant = {
      policy,
      starting: () => this.opening(),
      abandonStart: (reason) => this.abandonOpening(reason),
      park: () => this.admit(() => this.parkStorage()),
      reattach: () => this.admit(() => this.reattachStorage()),
      checkpoint: () => this.sync(),
      check: () => this.admit(() => this.checkStorage()),
      stopped: this.kernelRetirement.promise,
    }
    if (lifecycle) {
      this.enterLifecycle(() => lifecycle.watch(participant))
      return
    }
    void load()
      .then(({ pageLifecycle }) => this.enterLifecycle(() => pageLifecycle().watch(participant)))
      .then(this.lifecycleJoin?.resolve, (error: unknown) => this.abandonOpening(error))
  }

  /** Join the page lifecycle, unless the filesystem already left it. */
  private enterLifecycle(watch: () => (loss?: OwnerLoss) => void): void {
    if (this.leftLifecycle || this.shuttingDown || this.disposal) return
    const leave = watch()
    // Joining a hidden page can abandon the opening before `leave` is kept.
    if (this.leftLifecycle || this.shuttingDown) leave()
    else this.leaveLifecycle = leave
  }

  /**
   * Stop hearing page lifecycle changes: at shutdown, a failed start or a lost owner. Observers
   * hear that this storage ended, with `loss` when it was lost.
   */
  private exitLifecycle(loss?: OwnerLoss): void {
    this.leftLifecycle = true
    this.lifecycleJoin?.resolve()
    const leave = this.leaveLifecycle
    this.leaveLifecycle = undefined
    leave?.(loss)
  }

  private async parkStorage(): Promise<boolean> {
    await this.readyPromise
    const parked = await this.host.parkStorage()
    if (parked) this.markParked(true)
    return parked
  }

  private async reattachStorage(): Promise<void> {
    await this.readyPromise
    await this.host.reattachStorage()
    this.markParked(false)
  }

  private async checkStorage(): Promise<void> {
    await this.readyPromise
    await this.host.checkStorage()
  }

  /** `parked` is a flag on a ready filesystem: its status stays `Ready`. */
  private markParked(parked: boolean): void {
    if (this._state.status !== SharedFilesystemStatus.Ready) return
    if ((this._state.parked ?? false) === parked) return
    this.transitionState({ ...this._state, parked })
  }

  get state(): SharedFilesystemState {
    return this._state
  }

  /** Wait for readiness. Rejects on startup failure, or with `signal.reason` on abort. */
  ready(signal?: AbortSignal): Promise<void> {
    if (!signal) return this.publicReady
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      void this.publicReady
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort))
    })
  }

  /**
   * A new process identity for the caller to hand to its own process. Its lane and slot table
   * leave the runtime with it, so disposal leaves their charges to finalization.
   */
  createIdentity(): VfsIdentity {
    const identity = this.mintIdentity()
    this.reservations?.expose(identity.sab)
    this.reservations?.expose(identity.slotTable)
    for (const cell of ownCells(identity)) this.reservations?.expose(cell)
    return identity
  }

  private mintIdentity(): VfsIdentity {
    const backings = this.successors.mintBackings()
    return allocateVfsIdentity({
      allocator: this.allocator,
      ownerEpoch: this.ownerEpoch,
      rootRevocation: this.coreBackings.rootRevocation,
      eventNotify: this.coreBackings.eventNotify,
      caller: { uid: 1000, gid: 1000, umask: 0o022 },
      ...(backings ? { backings } : {}),
      ...(this.machineId !== undefined ? { machineId: this.machineId } : {}),
    })
  }

  /**
   * A process identity whose lane stays inside the runtime, for a root the runtime adopts
   * itself. Its process's physical stop returns the lane's charge; see `releaseLanes`.
   */
  createPrivateIdentity(): VfsIdentity {
    return this.chargeLane(this.mintIdentity())
  }

  /** Record a ledger lane (and optional context slot table) under the process holding it. */
  private chargeLane(identity: VfsIdentity, chargeSlotTable = true): VfsIdentity {
    if (chargeSlotTable) bindSleepLanes(identity, this.sleepBinding)
    const charge = this.reservations?.charge("filesystem-root", identity.sab)
    const context =
      chargeSlotTable && this.reservations ? chargeContext(this.reservations, identity) : undefined
    const slotTableCharge = context?.charge
    if (!charge && !slotTableCharge) return identity
    this.charges.record(identity, charge, context)
    return identity
  }

  /**
   * `identity`'s lane is posted to the kernel Worker now. Pin the page wrapper while the kernel
   * may still map it, and for an embedder's own Worker mark it exposed so it never refunds or
   * reuses before its receipt. A lane that never reaches the kernel, such as a command root's,
   * an exec successor whose clone was refused, or one whose post the host refuses after disposal
   * or a kernel failure, stays unpinned and the runtime's own.
   * Callers post in the same synchronous step, so `accepting` is exact.
   */
  private postingLane(identity: VfsIdentity): void {
    if (!this.host.accepting) return
    this.charges.pinPosted(identity)
    if (!this.embedderKernel) return
    this.charges.postedToEmbedder(identity.contextKey)
    this.reservations?.expose(identity.sab)
    this.reservations?.expose(identity.slotTable)
  }

  /** The runtime handed its process service out: no lane is refunded before its receipt. */
  handOutLanes(): void {
    if (!this.charges.handOut()) return
    this.successors.clearSpares()
    for (const contextKey of this.charges.contexts()) this.exposeProcess(contextKey)
    this.authorityLanes.exposeAll()
    this.parks.exposeAll()
  }

  /**
   * `context`'s lanes were handed beyond the runtime, such as through the process service's
   * `transportFor` or `networkPathScope`: they, its later lanes and an exec successor's are
   * never refunded before their receipts.
   */
  exposeProcess(contextKey: ContextKey): void {
    this.charges.expose(contextKey)
    this.parks.exposeProcess(contextKey)
  }

  /** A park posted for `context` may leave the runtime, so it is never reused. */
  private parkLeaves(contextKey: ContextKey): boolean {
    return this.embedderKernel || this.charges.handedOut || this.charges.exposed(contextKey)
  }

  private postingPark(
    contextKey: ContextKey,
    laneId: number,
    park: ParkKernelHold | undefined,
  ): SharedArrayBuffer | undefined {
    return this.parks.postingPark(
      contextKey,
      laneId,
      park,
      this.host.accepting,
      this.parkLeaves(contextKey),
    ).sab
  }

  /**
   * Record the kernel's release of `context`'s lanes. Only its success, or a proven kernel stop,
   * shows the kernel no longer maps them: a lost kernel's error proves nothing.
   */
  private kernelReleasing<T>(contextKey: ContextKey, pending: Promise<T>): Promise<T> {
    void pending.then(
      () => this.parks.releaseForContext(contextKey),
      () => {},
    )
    const charged = this.charges.get(contextKey)
    if (!charged || charged.kernel) return pending
    charged.kernel = pending.then(() => {
      charged.kernelReleased = true
      for (const lane of charged.lanes.values()) lane.pinned = undefined
      if (charged.currentAttachment) charged.currentAttachment.slotTable.pinned = undefined
      charged.releasing?.resolve()
    })
    charged.kernel.catch(() => {})
    return pending
  }

  private releaseChargeOnKernel(charged: ChargedLanes | undefined, refund: () => void): void {
    if (!charged) return
    if (this.kernelStopped || charged.kernelReleased) return refund()
    const exited = () => this.kernelRetirement.promise.then(refund)
    if (charged.kernel) {
      void charged.kernel.then(refund, exited)
      return
    }
    charged.releasing ??= Promise.withResolvers<void>()
    void Promise.race([charged.releasing.promise, this.kernelRetirement.promise]).then(refund)
  }

  [retainOwnerSlots](context: ContextKey) {
    return this.charges.retainSlots(context, this.filesystemBuffers)
  }

  /**
   * Every Worker that held `identity`'s process lanes, primary and thread lanes alike, has
   * physically stopped. Return their charges once the kernel has also let go of them, instead
   * of waiting for a finalization callback that may never run: when its release of the context
   * succeeds, or once it is proven stopped. Otherwise the lanes keep their charges until
   * disposal or their receipts. The root lane lives as long as the runtime; disposal returns it.
   */
  releaseLanes(identity: Pick<VfsIdentity, "contextKey">, unmapped = true): void {
    if (identity.contextKey === this.rootIdentity.contextKey) return
    this.charges.settleRelease(
      identity.contextKey,
      unmapped,
      this.filesystemBuffers,
      (charged, refund) => this.releaseChargeOnKernel(charged, refund),
      this.successors.recycler,
    )
  }

  /**
   * Connect a guest client to `identity`'s lane. Connecting the same identity again replaces
   * the previous connection: the kernel retires and interrupts the previous attachment, joins
   * its active request, and only then acknowledges the replacement so the new guest does not
   * publish before handoff completes. The caller must ensure the previous client is gone
   * first — closing its port alone does not cancel an async JS call sharing the same lane.
   */
  connect(identity: VfsIdentity, park?: ParkKernelHold): VfsConnection {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      park?.release()
      throw new FilesystemError(11, "Filesystem is revoked or disposed")
    }
    if (identity.contextKey !== this.rootIdentity.contextKey) this.charges.deferGuest(identity)
    const staged = this.staged.take(identity)
    if (staged) {
      park?.release()
      return staged
    }
    const channel = new MessageChannelConstructor()
    const attachGeneration = beginLaneAttach(identity.sab)
    this.lanes.set(identity.laneId, identity)
    const { sab: parkSab, replaced: previousPark } = this.parks.postingPark(
      identity.contextKey,
      identity.laneId,
      park,
      this.host.accepting,
      this.parkLeaves(identity.contextKey),
    )
    if (this.ownershipLost) wakeVfsLaneLost(identity, this.parks.viewFor(identity.laneId))
    this.postingLane(identity)
    const attach = this.host.attachGuestLane(
      identity.laneId,
      identity.contextKey,
      identity.sab,
      channel.port1,
      identity.caller,
      attachGeneration,
      identity.slotTable,
      parkSab,
      undefined,
      this.kernelEndpoints?.rootOf(identity.contextKey),
    )
    this.parks.bindGuestAttach(attach, identity.laneId, park, previousPark, (error) => {
      const releasable = this.canReleaseRefusedAttach(error)
      if (laneTargetGeneration(identity.sab) !== attachGeneration) return releasable
      revokeVfsIdentity(identity)
      this.parks.wakeLane(identity.laneId)
      if (!releasable) return false
      this.lanes.delete(identity.laneId)
      this.charges.unpin(identity.contextKey, identity.laneId, false)
      return true
    })
    return { ...identity, port: channel.port2, attachGeneration }
  }

  /**
   * Map or drop a process root's directory for `/proc`. A drop resolves once the kernel no longer
   * maps the buffer: it acknowledged the drop, or its exit is proven. Until then the buffer stays
   * referenced here. An embedder `workers.fs` Worker reaches it, so it is exposed as it is posted.
   */
  setProcessDirectory(root: number, directory: SharedArrayBuffer | null): Promise<void> {
    const exited = this.kernelRetirement.promise
    if (this.disposed) return directory ? Promise.resolve() : exited
    if (directory) {
      this.processDirectories.set(root, directory)
      if (this.embedderKernel) this.reservations?.expose(directory)
    }
    const dropped = directory ? undefined : this.processDirectories.get(root)
    // A stopped or lost kernel rejects the call, yet may still map the buffer until its exit is
    // proven, so only a failed call waits for that proof.
    const answered = this.host.setProcessDirectory(root, directory).catch(() => exited)
    return answered.then(() => {
      if (dropped && this.processDirectories.get(root) === dropped)
        this.processDirectories.delete(root)
    })
  }

  setTtyTable(contextKey: ContextKey, buffer: SharedArrayBuffer | null): void {
    if (this.disposed) return
    if (buffer && !this.stampedTtyTables.has(buffer)) {
      stampTtyTableBootTimeOnce(buffer, this.bootEpochNs)
      this.stampedTtyTables.add(buffer)
    }
    void this.host.setTtyTable(contextKey, buffer).catch(() => {})
  }

  initProcessCwd(
    identity: VfsIdentity,
    cwd: string,
    image?: ImageRecord,
    task?: TaskBinding,
  ): Promise<{ readonly commit: () => Promise<void>; readonly rollback: () => Promise<void> }> {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      return Promise.reject(new FilesystemError(11, "Filesystem is revoked or disposed"))
    }
    return initProcessCwdOnHost(this.host, identity, cwd, () => this.disposed, image, task)
  }

  /** Charge the lane, reserve the context and attach before any irreversible exec work. */
  reserveSuccessor(
    source: VfsIdentity,
    selection: ExecSelection,
    cwd?: string,
    park?: ParkKernelHold,
    image?: ImageRecord,
  ): Promise<ReservedSuccessor> {
    return this.successors.reserveSuccessor(source, selection, cwd, park, image)
  }

  /**
   * Page receipt of a spawned child: mint its identity around the context the process owner
   * issued, with a lane from this page's reservation, and attach it.
   */
  attachSpawned(
    template: VfsIdentity,
    child: SpawnedFilesystem,
    park?: ParkKernelHold,
  ): Promise<StagedSuccessor> {
    return this.successors.attachSpawned(template, child, park)
  }

  /** Exit a spawned context the page took over; tracked like a reap, so `drain` joins it. */
  exitSpawned(contextKey: ContextKey, retiresChildContextKey?: ContextKey): Promise<void> {
    if (this.kernelHalted) return Promise.resolve()
    return this.released(
      this.track(
        this.kernelReleasing(contextKey, this.host.exitProcess(contextKey, retiresChildContextKey)),
      ),
    )
  }

  /**
   * The process owner's authority lane. Its id comes from the runtime identity allocator, so no
   * guest lane can collide with it, and its 68 KiB are charged as owner control memory. It is
   * woken on loss and `stopped` is registered before the kernel admits it, so a loss at any point
   * reaches the owner. Only the kernel's own refusal, or proof the request was never sent, proves
   * it holds nothing under the lane's id: the lane is then woken as lost and `stopped` runs at
   * once. Otherwise `stopped` runs only once the kernel Worker's exit is proven. The lane retires
   * by the rule at `retireAuthorityLane`.
   */
  openSpawnLane(stopped: () => void): SpawnLane {
    return this.authorityLanes.open(stopped)
  }

  fenceSpawnLane(laneId: number): Promise<boolean> {
    return this.authorityLanes.fence(laneId)
  }

  releaseSpawnLane(laneId: number): void {
    this.authorityLanes.release(laneId)
  }

  /** Returns whether the listener was still registered, so it ran here or will run at stop. */
  private onKernelStopped(listener: () => void): () => boolean {
    return this.parks.onKernelStopped(this.kernelStopped, listener)
  }

  connectSibling(
    identity: VfsIdentity,
    park?: ParkKernelHold,
    creator?: CreatorLane,
  ): VfsConnection {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      park?.release()
      throw new FilesystemError(11, "Filesystem is revoked or disposed")
    }
    let sibling: VfsIdentity
    try {
      sibling = this.chargeLane(createSiblingVfsIdentity(identity, this.allocateLane), false)
    } catch (error) {
      park?.release()
      throw error
    }
    if (sibling.contextKey !== this.rootIdentity.contextKey) this.charges.deferGuest(sibling)
    this.siblingLanes.add(identity.contextKey, sibling)
    const channel = new MessageChannelConstructor()
    const attachGeneration = beginLaneAttach(sibling.sab)
    const parkSab = this.postingPark(sibling.contextKey, sibling.laneId, park)
    if (this.ownershipLost) wakeVfsLaneLost(sibling, this.parks.viewFor(sibling.laneId))
    this.postingLane(sibling)
    const attach = this.host.attachGuestLane(
      sibling.laneId,
      sibling.contextKey,
      sibling.sab,
      channel.port1,
      sibling.caller,
      attachGeneration,
      sibling.slotTable,
      parkSab,
      creator,
      this.kernelEndpoints?.rootOf(identity.contextKey),
    )
    this.parks.bindSiblingAttach(attach, sibling.laneId, park, (error) => {
      const releasable = this.canReleaseRefusedAttach(error)
      if (laneTargetGeneration(sibling.sab) !== attachGeneration) return releasable
      this.siblingLanes.forget(sibling)
      wakeVfsLaneLost(sibling, this.parks.viewFor(sibling.laneId))
      if (!releasable) return false
      this.charges.unpin(sibling.contextKey, sibling.laneId, false)
      return true
    })
    return { ...sibling, port: channel.port2, attachGeneration }
  }

  /** Exec quiesces only this lane. The revocation cells and slot table are process-wide. */
  revokeLane(identity: VfsIdentity): Promise<void> {
    wakeVfsLaneLost(identity, this.parks.viewFor(identity.laneId))
    return this.track(this.host.detachGuestLane(identity.laneId, { releasePin: false }))
  }

  /**
   * Every predecessor image has stopped. Retire the context with same-task lock semantics. A
   * process that ends first aborts `cancelled`, and only then releases the successor. Nothing may
   * wait between the check here and the request, so the kernel always sees the handover first.
   */
  async retirePredecessor(
    identity: VfsIdentity,
    successor: number,
    cancelled: AbortSignal,
  ): Promise<void> {
    reapVfsIdentity(identity)
    if (this.lanes.has(identity.laneId)) await this.detachLane(identity)
    // Without a successor this context exits with its process: see `quiesce`.
    if (cancelled.aborted) return
    this.staged.drop(identity.laneId)
    await this.track(
      this.kernelReleasing(
        identity.contextKey,
        this.host.retireContext(identity.contextKey, successor),
      ),
    )
  }

  /** The image's Worker is gone: its lane, pin and bytes return, even when it is the former main. */
  detachLane(identity: VfsIdentity): Promise<void> {
    const settled = this.endLane(identity).then((unmapped) => unmapped())
    void settled.catch(() => {})
    return settled
  }

  /**
   * The lane's thread ended, so the kernel lets go of the lane and its pin. Its Worker may still map
   * the lane: call the result once that Worker's exit is proven, which returns the bytes.
   */
  async endLane(identity: VfsIdentity): Promise<() => void> {
    const lane = this.siblingLanes.forget(identity) ?? identity
    wakeVfsLaneLost(lane, this.parks.viewFor(lane.laneId))
    await this.track(this.host.detachGuestLane(lane.laneId, { releasePin: true }))
    const primary = this.lanes.delete(lane.laneId)
    if (!primary) this.charges.unpin(lane.contextKey, lane.laneId, false)
    this.parks.releaseForLane(lane.laneId)
    return () => {
      if (!primary)
        this.charges.unpin(lane.contextKey, lane.laneId, true, (entry) =>
          this.successors.recycleLane(entry),
        )
    }
  }

  fork(): VfsConnection {
    return this.connect(this.createIdentity())
  }

  publishImage(identity: VfsIdentity, argv: readonly string[], exePath?: string): void {
    if (this.disposed || isVfsIdentityRevoked(identity)) return
    void this.track(this.host.publishImage(identity.contextKey, argv, exePath)).catch(() => {})
  }

  revoke(identity: VfsIdentity): void {
    revokeVfsIdentity(identity)
    this.parks.wakeLane(identity.laneId)
    this.siblingLanes.wakeContext(identity.contextKey, this.parks)
    // Logical revocation fences RPCs without proving direct-plane I/O stopped (I1).
    void this.track(this.host.detachGuestLane(identity.laneId, { releasePin: false })).catch(
      () => {},
    )
  }

  reap(identity: VfsIdentity): void {
    void this.reapProcess(identity).catch(() => {})
  }

  /**
   * Reap `identity` and resolve once the kernel has released its process and lanes. A kernel
   * that never started or is gone has nothing to wait on, as in `quiesce`.
   */
  reapProcess(identity: VfsIdentity): Promise<void> {
    reapVfsIdentity(identity)
    this.parks.wakeLane(identity.laneId)
    this.siblingLanes.takeAll(identity.contextKey, this.parks)
    this.lanes.delete(identity.laneId)
    this.staged.drop(identity.laneId)
    const exit = this.kernelReleasing(
      identity.contextKey,
      this.host.exitProcess(identity.contextKey, undefined, {
        keepProducerMemory: this.producerMemories.has(identity.contextKey),
      }),
    )
    const tracked = this.track(exit)
    void tracked.catch(() => {})
    if (
      this.ownershipLost ||
      this._state.status !== SharedFilesystemStatus.Ready ||
      this.kernelHalted
    )
      return Promise.resolve()
    return this.released(tracked)
  }

  /**
   * Revoke, join admitted filesystem sections, then release the kernel lane and process. A
   * kernel that never started or is gone has nothing to release; any other failure rejects.
   */
  async quiesce(identity: VfsIdentity): Promise<void> {
    const siblings = this.siblingLanes.takeAll(identity.contextKey, this.parks)
    await waitForVfsQuiescence(identity)
    this.lanes.delete(identity.laneId)
    this.staged.drop(identity.laneId)
    if (this.ownershipLost || this._state.status !== SharedFilesystemStatus.Ready) return
    const detach = async () => {
      await Promise.all(
        Array.from(siblings, (sibling) =>
          this.host.detachGuestLane(sibling.laneId, { releasePin: true }),
        ),
      )
      await this.host.detachGuestLane(identity.laneId, { releasePin: true })
      await this.host.exitProcess(identity.contextKey, undefined, {
        keepProducerMemory: this.producerMemories.has(identity.contextKey),
      })
    }
    await this.released(this.kernelReleasing(identity.contextKey, detach()))
  }

  /** A release the lost or stopped kernel can no longer answer is already complete. */
  private async released(pending: Promise<void>): Promise<void> {
    try {
      await pending
    } catch (error) {
      if (this.ownershipLost || error instanceof VfsOwnerLostError) return
      if (isVfsErrnoError(error) && error.errno === Errno.EBADF) return
      throw error
    }
  }

  /**
   * Seal admission. Shutdown already ended every wait only disposal ends, such as a workspace lock
   * at startup or in an admitted `mounts.mount`, so the drain that follows never joins one.
   */
  beginRuntimeDispose(): void {
    this.cancelUnsentStartup()
    this.beginShutdown()
    this.sealed = true
    Atomics.store(
      new Int32Array(this.coreBackings.rootRevocation),
      REVOCATION_WORD,
      RevocationState.REVOKED,
    )
    this.stopWatches()
  }

  /** An owned kernel awaiting admission has received no backing and need not answer shutdown. */
  cancelUnsentStartup(): void {
    // A startup failure can reach stopWorkers before the host client exists.
    this.host?.cancelUnsentStartup()
    if (!kernelInitSent(this.host)) this.filesystemBuffers.releaseKernelMemory(false)
  }

  stopWatches(): void {
    for (const stop of Array.from(this.activeWatches)) stop()
    this.activeWatches.clear()
  }

  /**
   * The runtime around this filesystem failed before it existed: stop its Workers now, as a failed
   * startup does. One that cannot be stopped throws a `FilesystemStartupStopError` holding
   * `failure`, and the runtime keeps its charges and guard. No runtime disposal will follow, so
   * this starts the filesystem's own: a kernel that did not stop still gets its shutdown request,
   * releases its workspace locks, and once it answers or its shutdown deadline passes, the stop is
   * tried again.
   */
  abandon(failure: unknown): void {
    try {
      stopAfterFailure(failure, () => this.stopWorkers())
    } finally {
      void this.retire().catch(() => {})
    }
  }

  /** Dispose, reporting an unproven kernel exit once it is overdue. A later call joins again. */
  dispose(): Promise<void> {
    this.eventBridges?.socketEpoll.dispose()
    return this.boundedByKernelExit(this.retire()).catch((error) => {
      if (!this.kernelStopped) this.eventBridges?.socketEpoll.onKernelUnproven()
      throw error
    })
  }

  /** The whole disposal, which waits as long as the kernel's exit proof can still come. */
  retire(): Promise<void> {
    if (this.disposal) return this.disposal
    // Claim disposal before it calls out: a reentrant `dispose()`, such as from an abort that a
    // kernel request fired synchronously, joins this one instead of starting a second.
    const disposal = Promise.withResolvers<void>()
    this.disposal = disposal.promise
    disposal.resolve(this.performDispose())
    return disposal.promise
  }

  /**
   * `pending`, or a rejection once the kernel's exit has been unproven for `KERNEL_EXIT_WAIT_MS`
   * since the later of its stop request and the wait's first call. Charges, the page guard and
   * `pending` itself stay as they are: only the callers stop waiting. Calls share one promise
   * until that rejection; a call after it waits again with a fresh bound.
   */
  boundedByKernelExit<T>(pending: Promise<T>): Promise<T> {
    return this.exitDeadline.wait(pending)
  }

  private async performDispose(): Promise<void> {
    this.disposed = true
    this.successors.disposeSpares()
    this.charges.clearExposure()
    // A kernel awaiting admission is not asked anything, so no deadline runs on it.
    this.cancelUnsentStartup()
    this.beginShutdown()
    const shutdown = async () => {
      this.beginRuntimeDispose()
      await this.opfsIo.join(this.disposeKernel())
    }
    const outcome =
      this.disposalShutdown ??
      (this.disposalShutdown = await shutdown().then(
        () => ({ failed: false as const }),
        (error: unknown) => ({ failed: true as const, error }),
      ))
    // The Workers stop whatever the kernel answered; a failed stop outranks the answer.
    try {
      await this.stopWorkers()
      this.clearLanes()
    } catch (stop) {
      if (this.kernelStopFailed) this.disposal = undefined
      throw this.shutdownTracker.unstoppedAfterLoss(stop)
    } finally {
      // A disposal that stopped waiting on the kernel leaves no one to settle its startup.
      this.abandonStartup(new Error("Filesystem was disposed before its startup settled"))
      this.transitionState({ status: SharedFilesystemStatus.Disposed })
    }
    if (outcome.failed) throw outcome.error
    // A kernel disposal failed may have answered nothing: its loss is the result.
    if (this.shutdownTracker.loss) throw this.shutdownTracker.loss
  }

  /** Once the kernel Worker has stopped, the disposed facade keeps no guest lanes or staged ports. */
  private clearLanes(): void {
    this.staged.close()
    this.lanes.clear()
    this.siblingLanes.clear()
  }

  beginShutdown(): void {
    if (this.shuttingDown) return
    this.shuttingDown = true
    this.exitLifecycle()
    const host = this.host as VfsWorkerHostClient | undefined
    if (!host || this.skipKernelShutdown || this.ownershipLost) return
    const arm = () =>
      this.shutdownTracker.arm(!this.skipKernelShutdown && !this.ownershipLost, (loss) =>
        this.host.fail(loss),
      )
    host.onKernelWait = (awaiting, answered) => {
      if (answered) this.shutdownTracker.clear()
      if (awaiting > 0) arm()
    }
    if (host.awaiting > 0) arm()
    try {
      void host.endParkedWaits().catch(() => {})
    } catch (lost) {
      this.shutdownTracker.loss = lost as VfsOwnerLostError
    }
  }

  private async disposeKernel(): Promise<void> {
    // Admitted operations wait for startup. A persistent startup still waiting on its
    // workspace lock is cancelled by the kernel's disposal first, or joining them never ends.
    const abandoned = this.startupPending() ? this.host.dispose() : undefined
    await this.joinAdmitted()
    // A lost owner or a terminated kernel cannot be asked; a refused startup's live kernel can.
    if (abandoned) await abandoned
    else if (!this.skipKernelShutdown && !this.ownershipLost) await this.host.dispose()
  }

  private startupPending(): boolean {
    return (
      this.vfs.persistent &&
      this._state.status === SharedFilesystemStatus.Opening &&
      !this.skipKernelShutdown
    )
  }

  /**
   * The facade created the Workers, so it terminates them. Each is terminated once; a terminate
   * that throws is tried again on the next call.
   */
  private stopWorkers(): void | Promise<void> {
    if (this.kernelStopped) return
    if (this.kernelExit) return this.kernelExit
    if (this.opfsStopAttempt) return this.opfsStopAttempt
    this.cancelUnsentStartup()
    // A failed or unproven OPFS stop leaves the kernel, and the workspace lock it holds, alive
    // (#911): the I/O Worker may still hold the workspace's handles.
    let opfsExit: void | Promise<void>
    try {
      opfsExit = this.opfsIo.stop(kernelInitSent(this.host))
    } catch (error) {
      this.kernelStopFailed = true
      throw error
    }
    if (opfsExit) return this.awaitOpfsThenStopKernel(opfsExit)
    return this.stopKernel()
  }

  private awaitOpfsThenStopKernel(opfsExit: Promise<void>): Promise<void> {
    this.exitDeadline.start()
    const attempt = opfsExit.then(
      () => this.stopKernelAfterOpfs(),
      (error: unknown) => {
        this.opfsStopUnproven = true
        this.exitDeadline.settled()
        throw error
      },
    )
    this.opfsStopAttempt = attempt
    const clear = () => {
      if (this.opfsStopAttempt === attempt) this.opfsStopAttempt = undefined
    }
    attempt.then(clear, clear)
    return attempt
  }

  private stopKernelAfterOpfs(): void | Promise<void> {
    try {
      return this.stopKernel()
    } catch (error) {
      this.exitDeadline.pause()
      throw error
    }
  }

  private stopKernel(): void | Promise<void> {
    if (this.kernelStopped) return
    if (this.kernelExit) return this.kernelExit
    unprovenKernelStops.add(this)
    // A terminated kernel answers nothing more; its exit proof has its own bound.
    this.shutdownTracker.clear()
    const host: VfsWorkerHostClient | undefined = this.host
    let proof: void | Promise<void>
    try {
      proof = host ? host.stopOwnedWorker() : this.kernelWorker.terminate()
    } catch (error) {
      this.kernelStopFailed = true
      throw error
    }
    this.kernelStopFailed = false
    // Its stop is this page's own doing, not a loss. No reply is awaited now: a request in flight,
    // such as an authority lane's admission, settles. Startup may have failed before a client.
    host?.stopped(this.fatal ?? new VfsOwnerLostError("filesystem kernel stopped"))
    if (!proof) {
      this.finishKernelStop()
      return
    }
    this.kernelExit = this.parks.bindKernelExit(proof, () => this.finishKernelStop())
    const deadline = this.exitDeadline
    deadline.start()
    const settled = () => deadline.settled()
    this.kernelExit.then(settled, settled)
    return this.kernelExit
  }

  private finishKernelStop(): void {
    this.kernelStopped = true
    this.eventBridges?.socketEpoll.onKernelStopped()
    this.filesystemBuffers.releaseKernelMemory(kernelInitSent(this.host))
    this.kernelRetirement.resolve()
    this.successors.disposeSpares()
    this.charges.kernelStopped(this.rootIdentity.contextKey)
    this.parks.releaseAll()
    // The stopped kernel maps nothing: each pipe it still mapped returns to its server.
    this.kernelEndpoints?.stop()
    this.producerMemories.kernelEnded(true)
    unprovenKernelStops.delete(this)
    this.kernelExited()
    this.exitDeadline.settled()
  }

  /** The kernel's exit is proven: no record an authority lane cloned is live any more. */
  private kernelExited(): void {
    this.parks.notifyKernelExited()
    this.authorityLanes?.onKernelExited()
  }

  /**
   * The kernel was terminated: it answers no request any more, even while its exit is unproven.
   * Only `kernelStopped` lets backing go.
   */
  private get kernelHalted(): boolean {
    return this.kernelStopped || this.kernelExit !== undefined
  }
  private canReleaseRefusedAttach(error: unknown): boolean {
    return isCleanAttachRefusal(error, this.disposed || this.kernelHalted || this.ownershipLost)
  }

  /**
   * True when disposal must not send shutdown RPCs to the kernel: the kernel is already halted,
   * or OPFS I/O termination is awaiting/lacking exit proof (#911).
   */
  private get skipKernelShutdown(): boolean {
    return this.kernelHalted || this.opfsStopAttempt !== undefined || this.opfsStopUnproven
  }

  /** Whether the kernel's exit is proven and the OPFS I/O Worker stopped. */
  get stopped(): boolean {
    return this.kernelStopped
  }

  /** Whether the last kernel native terminate threw and disposal may retry stopping it. */
  get kernelStopFailure(): boolean {
    return this.kernelStopFailed
  }

  /**
   * Terminal failure of the kernel Worker or its OPFS I/O Worker, or workspaces lost to another
   * owner or a storage clear: latch it, wake every guest lane (primary and thread lanes), end host
   * watches and report the loss once.
   */
  private failOwner(error: Error, reason: OwnerLossReason = OwnerLossReason.Fault): void {
    if (this.ownershipLost) return
    this.ownershipLost = true
    this.fatal ??= error
    const loss: OwnerLoss = { reason, message: error.message }
    this.exitLifecycle(loss)
    Atomics.store(
      new Int32Array(this.coreBackings.rootRevocation),
      REVOCATION_WORD,
      RevocationState.REVOKED,
    )
    wakeVfsLaneLost(this.rootIdentity)
    for (const lane of this.lanes.values()) wakeVfsLaneLost(lane)
    this.siblingLanes.wakeAllLost()
    this.authorityLanes.wakeAllLost()
    this.parks.wakeAllAndNotifyLost()
    this.stopWatches()
    attemptStop(() => this.stopWorkers())
    if (!this.disposed) this.transitionState({ status: SharedFilesystemStatus.Failed, error })
    // A kernel report still on its way when disposal finished tells the page nothing.
    if (this._state.status !== SharedFilesystemStatus.Disposed) this.onOwnershipLost?.(loss)
  }

  /** Run one host operation under admission: refused once sealed, joined by `drain`. */
  private admit<T>(operation: () => Promise<T>): Promise<T> {
    if (this.sealed) return Promise.reject(new FilesystemError(11, "Filesystem is disposed"))
    return this.track(operation())
  }

  private track<T>(pending: Promise<T>): Promise<T> {
    this.admitted.add(pending)
    const settle = () => this.admitted.delete(pending)
    pending.then(settle, settle)
    return pending
  }

  private async joinAdmitted(): Promise<void> {
    while (this.admitted.size > 0) await Promise.allSettled(Array.from(this.admitted))
  }

  async readText(path: string, options: ReadFileOptions = {}): Promise<string | undefined> {
    const bytes = await this.readFile(path, options)
    return bytes === undefined ? undefined : textDecoder.decode(bytes)
  }

  /** Number of currently pinned executable leases held by this page facade. */
  get activeExecutableLeaseCount(): number {
    return this.hostOps.activeExecutableLeaseCount
  }

  /** Internal observer for `ExecutableBindingStore` trusted host-write notifications. */
  setHostWriteObserver(observer: HostWriteObserver | undefined): void {
    this.hostOps.setHostWriteObserver(observer)
  }

  /** Internal inspection of an already-queued trusted host write at `path`. */
  inFlightHostWrite(
    path: string,
  ):
    | { readonly id: number; readonly promise: Promise<HostFileIdentityRevision | undefined> }
    | undefined {
    return this.hostOps.inFlightHostWrite(path)
  }

  /**
   * Write and commit durably. Resolves only with a real durable commit receipt; a volatile
   * mount such as tmpfs cannot earn one, so the write rejects with `DurableWriteError`.
   */
  writeFileDurable(
    path: string,
    content: Uint8Array | string,
    options?: WriteFileOptions,
  ): Promise<DurableWriteReceipt> {
    return this.hostOps.writeFileDurable(path, content, options)
  }

  flush(_path?: string): Promise<void> {
    return this.hostOps.flush()
  }

  /** Every mount's commit or volatile barrier (Spec §12 `filesystem.sync`). */
  sync(): Promise<readonly SyncResult[]> {
    return this.hostOps.sync()
  }

  /** A root capability served by the kernel Worker (Spec §12 `filesystem.root`). */
  root(path: BytePath, options?: RootOptions): Promise<RootedFilesystem> {
    return this.hostOps.root(path, options)
  }

  reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult> {
    return this.hostOps.reconcile(volume, operation)
  }

  /** Scoped RuntimeView port for an owner-issued root (Spec §12 `createViewPort`). */
  createViewPort(grants: RuntimeViewGrants): MessagePort {
    if (this.sealed || this.ownershipLost) {
      throw new FilesystemError(11, "Filesystem is revoked or disposed")
    }
    return this.host.createViewPort(grants)
  }

  /**
   * Barrier: startup, every admitted host operation, then the kernel's join of every admitted
   * host and guest request.
   */
  async drain(): Promise<void> {
    await this.readyPromise
    await this.joinAdmitted()
    if (!this.ownershipLost) await this.host.drain()
  }

  /**
   * Runtime disposal's barrier. A startup failure or a readiness error was already reported by
   * `ready()`, and a lost owner by the state change, so neither is reported again. A kernel that
   * failed startup or was lost has nothing left to join; one still running is joined.
   */
  async drainForDisposal(): Promise<void> {
    await this.readyPromise.catch(() => {})
    await this.joinAdmitted()
    // A filesystem already disposing, as an aborted startup's does, drains in that disposal; the
    // runtime's `dispose()` joins it.
    if (this.startupFenced || this.ownershipLost || this.disposal) return
    try {
      await this.host.drain()
    } catch (error) {
      if (!this.ownershipLost) throw error
    }
  }

  stat(path: string, options: StatOptions = {}): Promise<PathStat | undefined> {
    return this.admit(() =>
      statFileOnHost(this.host, this.readyPromise, path, options.follow ?? true),
    )
  }

  lookup(path: string): Promise<Entry | undefined> {
    return this.admit(() => lookupPathOnHost(this.host, this.readyPromise, path))
  }

  /** Walk the path in the kernel; lexical `..` cancellation is not resolution. */
  resolvePath(path: string): Promise<ResolvedEntry | undefined> {
    return this.admit(() => resolvePathOnHost(this.host, this.readyPromise, path))
  }

  /** Internal VFS-owned executable lease acquisition for `ExecutableRegistry`. Never exposed publicly. */
  acquireExecutableLease(
    path: string,
    cwd?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<HostAcquiredExecutableLease | undefined> {
    return this.hostOps.acquireExecutableLease(path, cwd, signal)
  }

  /** Internal VFS-owned executable lease full-payload read. Never exposed publicly. */
  readExecutableLease(leaseId: number, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.hostOps.readExecutableLease(leaseId, maxBytes)
  }

  /** Internal VFS-owned executable lease release (idempotent). Never exposed publicly. */
  releaseExecutableLease(leaseId: number): Promise<void> {
    return this.hostOps.releaseExecutableLease(leaseId)
  }

  /** Internal VFS-owned unpinned executable probe for `exec_access`. Never exposed publicly. */
  probeExecutable(
    path: string,
    cwd?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<HostExecutableProbe | undefined> {
    return this.hostOps.probeExecutable(path, cwd, signal)
  }

  /** Share one download per pending file across guest opens and executable leases. */
  servePending(handler: PendingHandler): { dispose(): void } {
    if (this.sealed || this.ownershipLost || this.disposed)
      throw new FilesystemError(ECANCELED, "Filesystem is disposed")
    return this.host.servePending(handler)
  }

  /**
   * Register directory prefixes that materialize lazily on
   * `ENOENT` across guest path lookups and executable probes/leases, outside serialized mutations.
   */
  registerLazyPaths(spec: LazyPathSpec, materialize: LazyPathMaterializer): LazyPathRegistration {
    if (this.sealed || this.ownershipLost || this.disposed) {
      throw new FilesystemError(ECANCELED, "Filesystem is disposed")
    }
    return this.host.registerLazyPaths(spec, materialize)
  }

  /** Internal per-path serialized file identity lookup for `registerProgram`. Never exposed publicly. */
  statFileIdentity(path: string): Promise<HostFileIdentityRevision | undefined> {
    return this.hostOps.statFileIdentity(path)
  }

  /** Internal exclusive file write returning exact `{ fileIdentity, contentVersion }` for `installPrograms`. */
  writeFileExclusiveReceipt(
    path: string,
    content: Uint8Array,
    mode: number,
  ): Promise<HostFileIdentityRevision> {
    return this.hostOps.writeFileExclusiveReceipt(path, content, mode)
  }

  /** Internal read-only no-follow `ROOT_CALLER` marker/alias matcher for `installPrograms`. */
  matchFileContent(
    path: string,
    expected: Uint8Array,
    options?: MatchFileContentOptions,
  ): Promise<FileMatchResult> {
    return this.hostOps.matchFileContent(path, expected, options)
  }

  /** Internal revision-bound conditional replace-only write for `installPrograms`. */
  replaceFileIfMatches(
    path: string,
    bytes: Uint8Array,
    options: ConditionalFileMatchOptions,
  ): Promise<{ readonly file: FileIdentity; readonly contentVersion: ContentVersion } | undefined> {
    return this.hostOps.replaceFileIfMatches(path, bytes, options)
  }

  /** Internal revision-bound conditional remove for `installPrograms` uninstall/rollback. */
  removeFileIfMatches(path: string, options: ConditionalFileMatchOptions): Promise<boolean> {
    return this.hostOps.removeFileIfMatches(path, options)
  }

  /** Change POSIX mode bits on `path`, following symlinks across the full page namespace. */
  chmod(path: string, mode: number): Promise<void> {
    return this.admit(() => chmodOnHost(this.host, this.readyPromise, path, mode))
  }

  readFile(path: string, options: ReadFileOptions = {}): Promise<Uint8Array | undefined> {
    return this.admit(() => readFileOnHost(this.host, this.readyPromise, path, options))
  }

  listFiles(path = "/"): Promise<string[]> {
    return this.admit(() => listFilesOnHost(this.host, this.readyPromise, path))
  }

  mkdirp(path: string): Promise<void> {
    return this.admit(() => mkdirpOnHost(this.host, this.readyPromise, path))
  }

  writeFile(path: string, content: Uint8Array | string, options?: WriteFileOptions): Promise<void> {
    return this.hostOps.writeFile(path, content, options)
  }

  remove(path: string, condition?: RemoveCondition): Promise<boolean> {
    return this.admit(() => removePathOnHost(this.host, this.readyPromise, path, condition))
  }

  move(from: string, to: string): Promise<void> {
    return this.admit(() => movePathOnHost(this.host, this.readyPromise, from, to))
  }

  directoryHandle(path: string): Promise<DirectoryHandleLease> {
    return this.admit(() => openDirectoryHandleOnHost(this.host, this.readyPromise, path))
  }

  watch(path: string, options: FilesystemWatchOptions = {}): FilesystemWatchHandle {
    return createWatchHandle(this.readyPromise, this.host, this.activeWatches, path, options)
  }

  attachSocketScope(
    guest: VfsIdentity,
    directory: number,
  ): Promise<{
    readonly client: { asyncCall(op: string, args: unknown[]): Promise<unknown>; dispose(): void }
    readonly root: FileHandle
    readonly rootIno: number
  }> {
    return attachSocketScopeOnHost(
      this.host,
      this.readyPromise,
      this.allocator,
      guest,
      directory,
      () => this.disposed,
    )
  }

  /** Subscribe to mixed-poll watch-wake notifications for guest lanes. */
  onWatchWake(listener: (laneId: number) => void): () => void {
    return this.host.onWatchWake(listener)
  }

  setSignalfdMaskHandler(handler: SignalfdMaskHandler | undefined): void {
    this.eventBridges?.setSignalfdMaskHandler(handler)
  }

  notifyEpollSignal(root: number, pid: number, signal: number): Promise<void> {
    return (
      this.eventBridges?.notifyEpollSignal(
        root,
        pid,
        signal,
        !this.disposed && !this.kernelHalted,
      ) ?? Promise.resolve()
    )
  }

  notifyEpollTty(root: number, slot: number): void {
    this.eventBridges?.notifyEpollTty(root, slot, !this.disposed && !this.kernelHalted)
  }

  /** Subscribe to VFS owner loss notifications (fired after `OWNER_LOST` is published). */
  onOwnerLost(listener: () => void): () => void {
    return this.parks.onOwnerLost(this.ownershipLost, listener)
  }

  /** Resolve the context owning an attached guest lane id, if still tracked. */
  contextForLane(laneId: number): ContextKey | undefined {
    return (
      this.lanes.get(laneId)?.contextKey ??
      this.parks.contextFor(laneId) ??
      this.siblingLanes.contextFor(laneId)
    )
  }

  /**
   * Serve the pipes `server` names by id to the kernel: lanes then hand it the rings of the pipe
   * ends they install, so a lane that cannot map a ring reaches it through the kernel and the
   * process's last close of an end releases it whichever lane closes it. The kernel maps the
   * synthetic-file cursors lanes posted through `server` too.
   */
  serveKernelEndpoints(server: KernelEndpointServer): Promise<void> {
    const exposure =
      this.embedderKernel && this.reservations ? { reservations: this.reservations } : undefined
    const ledger = new KernelEndpointLedger(server, exposure)
    if (this.kernelStopped) ledger.stop()
    this.kernelEndpoints = ledger
    return this.host.serveKernelEndpoints(ledger.serving())
  }

  /** Whether a primary lane or an unclaimed launch port still reaches the page. */
  get hasPrimaryLanes(): boolean {
    return this.lanes.size > 0 || !this.staged.empty
  }

  /** Pipes the kernel maps now. */
  get kernelPipeCount(): number {
    return this.kernelEndpoints?.size ?? 0
  }

  socketKernelBridge() {
    return this.eventBridges!.socketKernelBridge()
  }

  private transitionState(next: SharedFilesystemState): void {
    this._state = Object.freeze(next)
    this.notifyState()
  }

  private notifyState(): void {
    const observed = this.onStateChange?.(this._state)
    if (observed) Promise.resolve(observed).catch(() => {})
  }
}
