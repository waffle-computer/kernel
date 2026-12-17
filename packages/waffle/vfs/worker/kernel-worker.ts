import { decodePathBytes } from "../../core/path-bytes.js"
import { encodeBytePath, type ParsedBytePath } from "../bytes.js"
import { admitAfterExitLock } from "./exit-lock.js"
import { ensureTtyTableBootTime, type TtyTableView } from "../../proc/tty/table.js"
import { DevfsDriver } from "../devfs.js"
import { DiskfsDriver } from "../diskfs/engine.js"
import { abortError, raceAbort } from "../diskfs/opfs-probe.js"
import { diskVolumeId, WorkspaceBusy } from "../diskfs/workspace-lock.js"
import { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import type { LastRefDrop } from "../kernel/ofd.js"
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js"
import { FsContextTable } from "../kernel/process-table.js"
import { PinWordRegistry } from "../kernel/slot-table.js"
import { RuntimeViewHost } from "../ownership/runtime-view.js"
import { ProcfsDriver } from "../procfs.js"
import { ProcfsSource } from "../kernel/procfs-source.js"
import { bootClock, bootEpochNs, installBootEpoch } from "../../core/control/boot-clock.js"
import { checkHostMounts, type HostMounts } from "./host-mount.js"
import {
  kernelProcfsSystem,
  kernelSystemLoad,
  validateKernelMemory,
} from "./kernel-procfs-system.js"
import {
  PublicRootedHandle,
  getOwnedRootedInternals,
  reconcileOperationOnDriver,
} from "../public/handles.js"
import type {
  MountSpec,
  OperationId,
  OperationReceipt,
  ReconcileResult,
  RootedFilesystem,
} from "../public/types.js"
import type { VfsRootedFilesystem } from "../rooted.js"
import { TmpfsBudget, TmpfsDriver } from "../tmpfs.js"
import { VfsKernelDispatcher } from "../transport/kernel-dispatcher.js"
import { RelayTargetKind, type EndpointRelayServer } from "../transport/kernel-ops-relay.js"
import { LaneSupervisor } from "../transport/supervisor.js"
import type { OwnerLoss, OwnerLossReason, StorageErrorDetail } from "../runtime-error.js"
import { DEFAULT_HANDOFF_TIMEOUT_MS } from "../diskfs/opfs-messages.js"
import {
  type ContextKey,
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type ContentVersion,
  type FileIdentity,
  type MountInfo,
  type RootOptions,
  type VolumeId,
  DriverKind,
  StorageBackend,
} from "../types.js"
import { ExecutableLeaseTable } from "./executable-leases.js"
import { HostWatches } from "./host/host-watches.js"
import { LazyPathRegistry } from "./lazy-paths.js"
import { KernelCells } from "./kernel-cells.js"
import { KernelEndpointHolds } from "./kernel-endpoint-holds.js"
import { PageRequests } from "./page-request.js"
import { SpawnHost } from "./spawn-host.js"
import {
  replaceWholeFileIfMatches,
  validateMatchFileRequest,
  validateWriteFileRequest,
} from "./conditional-write.js"
import {
  diskWorkspaceId,
  lockEligibleDisk,
  openOpfsVolume,
  type OpenedDisk,
  type OpfsVolumeHost,
} from "./disk-open.js"
import type { ParkableVolume, StoragePark } from "../ownership/storage-park.js"
import {
  HOST_CREATE_CALLER,
  listFilesRecursive,
  mkdirPath,
  readWholeFile,
  removePath,
  renamePath,
  rmdirPath,
  symlinkPath,
  unlinkPath,
  writeWholeFile,
} from "./host-file-io.js"
import { lookupPath, readlinkPath, resolvePath } from "./path-metadata.js"
import {
  deliverHandledRequest,
  formatErrorResponse,
  okResponse as ok,
  postPageReply,
  reportPageReplyFailure,
  type HandledRequest,
} from "./page-replies.js"
import { RuntimeStartupStage } from "../shared/startup-stage.js"
import {
  KernelRequestType,
  ViewPortMessageKind,
  type ViewPortRevoke,
  type ViewPortReply,
  OpfsLeaseEvent,
  ProducerMemoryEventType,
  STARTUP_STAGE_EVENT,
  SignalfdEventType,
  SocketEpollEventType,
  kernelRequestGuard,
  type KernelRequestOf,
  type KernelWorkerInitConfig,
  type KernelWorkerInitResult,
  type KernelEventSink,
  type KernelWorkerMountConfig,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
  type HostStartupStageNotification,
  type OwnedKernelControls,
  type RemoteValue,
} from "./protocol.js"
import { createKernelSharedMappingHost, KernelSharedOps } from "./kernel-shared-ops.js"
import { RemoteObjectTable } from "./remote-objects.js"
import type { PipeRingRelay } from "./pipe-ring-relay.js"
import type { SocketEpollWatchResult } from "./socket-epoll-bridge.js"
import {
  SocketTransfers,
  isSocketTransferRequest,
  type SocketTransferRequest,
} from "./socket-transfers.js"
import { SocketDropSequence } from "./socket-drop-sequence.js"
import {
  SocketReservationTracker,
  isSocketReservationRequest,
  type SocketReservationRequest,
} from "./socket-reservations.js"
import {
  SocketScopeRegistry,
  isSocketScopeRequest,
  type SocketScopeRequest,
} from "./socket-scopes.js"
import {
  WorkspaceTakeover,
  askPageRelease,
  closeDisks,
  settleBefore,
  type MountedDiskHandle,
} from "./workspace-takeover.js"

const DEFAULT_TMPFS_BUDGET_BYTES = 512 * 1024 * 1024
interface WorkerMessageScope {
  onmessage: ((event: MessageEvent) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

/** How long a storage park may take, commit included, before every volume detaches. */
const DEFAULT_PARK_BUDGET_MS = 1_500

/** Reports a startup stage the kernel reached while mounting a workspace during `init`. */
type StartupStageReport = (event: StartupStageEvent) => void
type StartupStageEvent = DistributiveOmit<HostStartupStageNotification, "type">
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** Requests a drain never joins: barriers, parked pipe I/O and the end of parked waits. */
const UNJOINED_REQUESTS: ReadonlySet<KernelWorkerRequest["type"]> = new Set([
  KernelRequestType.TRANSFER_PIPE,
  KernelRequestType.DRAIN,
  KernelRequestType.DISPOSE,
  KernelRequestType.END_PARKED_WAITS,
  KernelRequestType.CANCEL_EXECUTABLE_REQUEST,
])

/** The requests `dispatchSpecRequest` answers. */
const SPEC_REQUESTS = [
  KernelRequestType.ROOT_OPEN,
  KernelRequestType.OBJECT_CALL,
  KernelRequestType.OBJECT_RELEASE,
  KernelRequestType.RECONCILE,
  KernelRequestType.MOUNT_ADD,
  KernelRequestType.MOUNT_BIND,
  KernelRequestType.MOUNT_REMOVE,
  KernelRequestType.VIEW_PORT,
] as const
type SpecRequest = KernelRequestOf<(typeof SPEC_REQUESTS)[number]>
const isSpecRequest = kernelRequestGuard(SPEC_REQUESTS)

/** Requests `dispatchRequest` answers itself before it routes to an owner. */
type PreflightRequest = KernelRequestOf<
  | typeof KernelRequestType.INIT
  | typeof KernelRequestType.DISPOSE
  | typeof KernelRequestType.END_PARKED_WAITS
  | typeof KernelRequestType.ANSWER_PAGE_REQUEST
  | typeof KernelRequestType.MOUNT_LIST
  | typeof KernelRequestType.DRAIN
>

/** Lanes, processes, files, executables, watches and socket paths: the host's own requests. */
type HostRequest = Exclude<
  KernelWorkerRequest,
  | PreflightRequest
  | SpecRequest
  | SocketReservationRequest
  | SocketScopeRequest
  | SocketTransferRequest
>

function bytePathText(path: BytePath): string {
  return typeof path === "string" ? path : decodePathBytes(path)
}

/** Strategies a kernel host resolves once, at construction. */
export interface KernelWorkerHostOptions {
  /** Resolve catalog eligibility and acquire the workspace lock after mount validation. */
  readonly lockDisk?: typeof lockEligibleDisk
  readonly openDisk?: (
    workspace: string,
    create: boolean,
    spec: KernelWorkerMountConfig,
    signal: AbortSignal,
    releaseLock: (() => void) | undefined,
    onHandoffWait?: (detail: StorageErrorDetail) => void,
  ) => Promise<OpenedDisk>
  readonly hostDirectories?: () => HostMounts
  /** Construct the single engine that owns this host's mounts. */
  readonly createEngine?: (tmpfsBudget: TmpfsBudget) => VfsEngine
  /**
   * Joins admitted host requests and guest-lane requests before a drain answers, a takeover
   * commits or disposal closes the disks. It receives the host's own join and settles with it;
   * the default runs that join directly.
   */
  readonly joinAdmitted?: (join: () => Promise<void>) => Promise<void>
  /** How long a storage park may take before it detaches (default 1,500 ms). */
  readonly parkBudgetMs?: number
}

/**
 * Authoritative single-owner VFS Kernel Worker runtime (Spec Sections 3, 9, 10, 14 Phase 5).
 * Owns one `VfsEngine`, one `VfsSupervisor`, one `VfsKernelDispatcher`, and all mounted disks
 * (isolating OPFS sync access handles inside sibling `opfs-io-worker.ts`).
 */
export class VfsKernelWorkerHost {
  private readonly hostDirectories: HostMounts | undefined
  private readonly engine: VfsEngine
  private readonly supervisor: LaneSupervisor
  private readonly pinRegistry: PinWordRegistry
  private readonly processTable: FsContextTable
  private readonly dispatcher: VfsKernelDispatcher
  private readonly transfers: SocketTransfers
  private readonly socketScopes: SocketScopeRegistry
  private readonly ttyTables = new Map<ContextKey, TtyTableView>()
  private readonly procfs: ProcfsSource
  private readonly socketReservations: SocketReservationTracker
  /** The numbers of the socket drop events, published to the page's routers. */
  private readonly socketDrops = new SocketDropSequence()
  private tmpfsBudget = new TmpfsBudget(DEFAULT_TMPFS_BUDGET_BYTES)
  private readonly mountedDisks: MountedDiskHandle[] = []
  /** Unmounted volumes a detached reference still holds, each with the retirement closing it. */
  private readonly retiringDisks = new Map<MountedDiskHandle, Promise<void>>()
  private readonly lockDisk: typeof lockEligibleDisk
  private readonly openDisk: KernelWorkerHostOptions["openDisk"]
  /**
   * Aborted when the page starts disposing, before it drains: cancels every waiting workspace
   * lock, at startup or in a later `mounts.mount`, so disposal never joins one.
   */
  private readonly lifetime = new AbortController()
  /** Disposal ended every parked wait: a later watch ends at once. */
  private parkedWaitsEnded = false
  /** Aborted when a takeover starts; renewed when that takeover fails and the runtime stays. */
  private takeoverLockWaits = new AbortController()
  private takeover: WorkspaceTakeover | undefined
  private readonly hostWatches: HostWatches
  private readonly executableLeases: ExecutableLeaseTable
  private readonly lazyPaths: LazyPathRegistry
  private readonly activeExecutableRequests = new Map<number, AbortController>()
  private readonly sharedOps: KernelSharedOps
  private readonly emitEvent: KernelEventSink | undefined
  private readonly unsubAutoSync: () => void
  private readonly ownerId = Symbol("waffle-kernel-worker")
  private readonly remote = new RemoteObjectTable()
  private readonly receipts = new Map<VolumeId, Map<OperationId, OperationReceipt>>()
  private readonly viewHost: RuntimeViewHost
  /** Admitted host requests; `drain` and `dispose` join them before they answer. */
  private readonly hostOps = new Set<Promise<void>>()
  private readonly spawns: SpawnHost
  private config: KernelWorkerInitConfig = { mounts: [] }
  private nextViewId = 1
  private bgSyncTimer: ReturnType<typeof setTimeout> | undefined
  private initialized = false
  private initPromise: Promise<void> | undefined
  /** Where the diskfs root at `/` is stored, once it mounted. */
  private rootBackend: "opfs" | "memory" | undefined
  /**
   * A volume lost before startup finished; `init` fails with its error. `reason` is set when the
   * volume's storage was lost, which the page also hears as a loss, and not when its I/O Worker was.
   */
  private startupLoss: { readonly error: Error; readonly reason?: OwnerLossReason } | undefined
  /** The storage loss that failed `init`. The page hears it just before the reply that fails `init`. */
  private failedInitLoss: OwnerLoss | undefined
  /** A takeover is settling which disks it closes: no further diskfs mount attaches. */
  private mountsHeld = false
  private readonly attachingMounts = new Set<Promise<MountInfo>>()
  /** Join every admitted host request and every admitted guest lane request. */
  private readonly joinAdmitted: () => Promise<void>
  private readonly parkBudgetMs: number
  /** Loaded with the first park or reattach request. */
  private storagePark: StoragePark | undefined
  private storageParkLoading: Promise<StoragePark> | undefined
  /** Diskfs mounts under way: a park that finds one keeps storage. */
  private diskMountsUnderWay = 0
  private disposed = false
  /** The kernel's requests the page answers (`ANSWER_PAGE_REQUEST`). */
  private readonly page = new PageRequests(() => this.emitEvent)
  /** The pipe-end rings lanes hand over once the page serves its pipes. */
  private readonly endpointHolds = new KernelEndpointHolds(
    () => this.emitEvent,
    () => !this.disposed,
    this.page,
  )
  /** `ENDPOINT_IO`'s server: each part loads on the first operation that reaches it. */
  private readonly endpointRelay: EndpointRelayServer = {
    flags: async (target) => (await this.cells.server()).flags(target),
    mappedHandle: async (user) => (await this.endpointHolds.server()).mappedHandle(user),
    serve: async (target, op, request, arg, reply) => {
      if (target.kind === RelayTargetKind.CURSOR) {
        return (await this.cells.server()).serve(target, op, request, arg)
      }
      return (await this.endpointHolds.server()).serve(target, op, request, Number(arg), reply)
    },
  }
  /** The description cells lanes post to the page, which the kernel relays on request. */
  private readonly cells = new KernelCells(() => this.emitEvent, this.page)

  constructor(emitEvent?: KernelEventSink, options: KernelWorkerHostOptions = {}) {
    this.emitEvent = emitEvent
    this.lockDisk = options.lockDisk ?? lockEligibleDisk
    this.openDisk = options.openDisk
    this.hostDirectories = options.hostDirectories?.()
    const join = () => this.joinAdmittedWork()
    const joinAdmitted = options.joinAdmitted
    this.joinAdmitted = joinAdmitted ? () => joinAdmitted(join) : join
    this.parkBudgetMs = options.parkBudgetMs ?? DEFAULT_PARK_BUDGET_MS
    this.engine =
      options.createEngine?.(this.tmpfsBudget) ?? new VfsEngine({ tmpfsBudget: this.tmpfsBudget })
    this.hostWatches = new HostWatches(this.engine, () => this.emitEvent)
    this.supervisor = new LaneSupervisor()
    this.pinRegistry = new PinWordRegistry()
    // Only the network layer reads drop events, and only for sockets: posting pipe, terminal and
    // device drops would cost every close a message nobody reads.
    const onLastFdClosed = (drop: LastRefDrop) => {
      if (this.disposed || drop.kind !== OfdResourceKind.SOCKET_END) return
      this.postSocketDrop("last-fd-closed", drop)
    }
    const onLastRef = (drop: LastRefDrop) => {
      if (this.disposed) return
      if (drop.cellId !== undefined) this.cells.ended(drop.descriptionId, drop.cellId)
      if (drop.kind !== OfdResourceKind.SOCKET_END) return
      this.postSocketDrop("last-ref-drop", drop)
    }
    this.processTable = new FsContextTable(this.engine, {
      // `/proc` reads the same clock: start times, `uptime` and `btime` share one boot.
      clock: bootClock,
      systemLoad: () =>
        kernelSystemLoad(
          kernelProcfsSystem(bootClock, this.processTable.systemInfo, this.config),
          this.procfs,
        ),
      pinRegistry: this.pinRegistry,
      onLastFdClosed,
      onLastRef,
      onCellRelease: (cellId) => {
        if (!this.disposed) this.cells.release(cellId)
      },
      endpointHolds: this.endpointHolds,
      fifoPipes: () => this.endpointHolds.fifoPipes(),
      readFlagsCell: async (ofd, flags) =>
        Atomics.load(
          await (
            await this.cells.server()
          ).flags({
            cellId: flags.id,
            installer: flags.installer,
            descriptionId: ofd.id,
            open: () => !ofd.isClosed,
          }),
          0,
        ),
      // A terminal table belongs to a context, so an exec predecessor's late retirement drops
      // only its own entry, never its successor's.
      onContextInherited: (sourceContextKey, childContextKey) => {
        const parentTable = this.ttyTables.get(sourceContextKey)
        if (parentTable) this.ttyTables.set(childContextKey, parentTable)
      },
      onContextRetired: (contextKey) => {
        this.ttyTables.delete(contextKey)
      },
    })
    this.lazyPaths = new LazyPathRegistry(this.page)
    this.executableLeases = new ExecutableLeaseTable(
      this.engine,
      (ctx, fn) => this.processTable.withCwdRefForContext(ctx, fn),
      HOST_CREATE_CALLER,
      this.lazyPaths,
    )
    this.socketReservations = new SocketReservationTracker({
      processTable: this.processTable,
      pinRegistry: this.pinRegistry,
      drops: this.socketDrops,
      onLastFdClosed,
      onLastRef,
    })
    let cachedPipeRelay: PipeRingRelay | undefined
    this.dispatcher = new VfsKernelDispatcher(this.engine, this.supervisor, {
      processTable: this.processTable,
      pinRegistry: this.pinRegistry,
      useWaitAsyncDoorbell: true,
      onWatchWake: (laneId) => {
        if (!this.disposed) this.emitEvent?.({ type: "watch-wake", laneId })
      },
      relayEndpoints: () => Promise.resolve(this.endpointRelay),
      sharedMappingHost: createKernelSharedMappingHost({
        isDisposed: () => this.disposed || !this.emitEvent,
        askPage: (build) => this.page.ask(build),
        emitDetached: (contextKey, attachSeq) =>
          this.emitEvent?.({ type: ProducerMemoryEventType.DETACHED, contextKey, attachSeq }),
      }),
      signalfdBridge: {
        setMask: async (ofdId, mask) => {
          if (this.disposed || !this.emitEvent) return
          await this.page.ask<void>((request) => ({
            type: SignalfdEventType.SET_MASK,
            ofdId,
            mask,
            request,
          }))
        },
        deleteMask: (ofdId) => {
          if (this.disposed) return
          this.emitEvent?.({ type: SignalfdEventType.DELETE_MASK, ofdId })
        },
      },
      epollHost: {
        watchSocket: async (endpointId, slotIndex, needsSlab) => {
          if (this.disposed || !this.emitEvent) {
            throw new VfsErrnoError(Errno.EIO, "VFS Kernel Worker is disposed")
          }
          const result = await this.page.askOrThrow<SocketEpollWatchResult>((request) => ({
            type: SocketEpollEventType.WATCH,
            endpointId,
            slotIndex,
            needsSlab,
            request,
          }))
          if (!result) {
            throw new VfsErrnoError(Errno.EIO, "VFS Kernel Worker socket epoll watch cancelled")
          }
          return result
        },
        unwatchSocket: async (endpointId, slotIndex) => {
          if (this.disposed || !this.emitEvent) {
            throw new VfsErrnoError(Errno.EIO, "VFS Kernel Worker is disposed")
          }
          const ack = await this.page.askOrThrow<boolean>((request) => ({
            type: SocketEpollEventType.UNWATCH,
            endpointId,
            slotIndex,
            request,
          }))
          if (!ack) {
            throw new VfsErrnoError(
              Errno.EIO,
              "VFS Kernel Worker socket epoll unwatch unacknowledged",
            )
          }
        },
        watchSignal: async (pid, watching) => {
          if (this.disposed || !this.emitEvent) {
            if (watching) throw new VfsErrnoError(Errno.EIO, "VFS Kernel Worker is disposed")
            return
          }
          if (!watching) {
            this.emitEvent({ type: SignalfdEventType.WATCH_SIGNAL, pid, watching: false })
            return
          }
          const ack = await this.page.askOrThrow<boolean>((request) => ({
            type: SignalfdEventType.WATCH_SIGNAL,
            pid,
            watching: true,
            request,
          }))
          if (!ack) {
            throw new VfsErrnoError(
              Errno.EIO,
              "VFS Kernel Worker signal epoll watch unacknowledged",
            )
          }
        },
        watchTty: async (watching) => {
          if (this.disposed || !this.emitEvent) {
            if (watching) throw new VfsErrnoError(Errno.EIO, "VFS Kernel Worker is disposed")
            return
          }
          if (!watching) {
            this.emitEvent({ type: SignalfdEventType.WATCH_TTY, watching: false })
            return
          }
          const ack = await this.page.askOrThrow<boolean>((request) => ({
            type: SignalfdEventType.WATCH_TTY,
            watching: true,
            request,
          }))
          if (!ack) {
            throw new VfsErrnoError(Errno.EIO, "VFS Kernel Worker tty epoll watch unacknowledged")
          }
        },
        readPendingSignals: (pid) => this.procfs.readPendingSignals(pid),
        pipeRelay: {
          watchPipeEpoll: async (watchId, targets, onWake, hideHangup) => {
            const server = await this.endpointHolds.server()
            cachedPipeRelay = server
            return server.watchPipeEpoll(watchId, targets, onWake, hideHangup)
          },
          unwatchPipeEpoll: (watchId) => {
            cachedPipeRelay?.unwatchPipeEpoll(watchId)
          },
          readPipeEpoll: (watchId, hideHangup) =>
            cachedPipeRelay?.readPipeEpoll(watchId, hideHangup),
        },
        ttyTables: this.ttyTables,
      },
      lazyPaths: this.lazyPaths,
    })
    this.sharedOps = new KernelSharedOps(
      this.engine,
      this.processTable,
      this.dispatcher.sharedMappings,
      (contextKey) => this.dispatcher.detachProducerMemory(contextKey),
    )
    this.procfs = new ProcfsSource(
      this.processTable,
      undefined,
      this.ttyTables,
      bootClock,
      this.dispatcher.activity,
    )
    this.spawns = new SpawnHost({
      supervisor: this.supervisor,
      dispatcher: this.dispatcher,
      processTable: this.processTable,
    })
    this.socketScopes = new SocketScopeRegistry(this.engine, this.processTable)
    this.transfers = new SocketTransfers(
      this.processTable,
      this.endpointHolds,
      this.socketScopes,
      this.sharedOps.readHandles,
      this.engine,
    )
    this.viewHost = new RuntimeViewHost(this.engine, this.supervisor)
    this.unsubAutoSync = this.engine.onNamespaceChange(() => {
      this.scheduleBackgroundSync()
    })
  }

  private scheduleBackgroundSync(): void {
    if (this.disposed || !this.initialized || this.mountedDisks.length === 0) return
    if (this.bgSyncTimer !== undefined) clearTimeout(this.bgSyncTimer)
    this.bgSyncTimer = setTimeout(() => {
      this.bgSyncTimer = undefined
      if (this.disposed || this.mountedDisks.length === 0) return
      void this.engine.syncAll().catch(() => {})
    }, 40)
  }

  async handleRequest(
    req: KernelWorkerRequest,
    deliver?: (handled: HandledRequest) => Promise<void>,
  ): Promise<HandledRequest> {
    const response = this.dispatchRequest(req).catch((err: unknown): HandledRequest => ({
      response: formatErrorResponse(req.id, err),
    }))
    const task = response.then(async (handled) => {
      // The page stops this Worker on a failed init: a takeover that cancelled startup commits,
      // closes and replies first.
      if (req.type === KernelRequestType.INIT && !handled.response.ok) {
        await this.takeover?.settled()
        this.reportFailedInitLoss()
      }
      await deliverHandledRequest(handled, deliver)
      return handled
    })
    if (!UNJOINED_REQUESTS.has(req.type) && !this.remote.parks(req)) {
      // A takeover's quiesce joins init's dispatch. Its reply stays unjoined: a failed init's reply
      // waits for that takeover.
      const settled = (req.type === KernelRequestType.INIT ? response : task).then(
        () => {},
        () => {},
      )
      this.hostOps.add(settled)
      void settled.finally(() => this.hostOps.delete(settled))
    }
    return task
  }

  /**
   * The page is disposing: end every wait that only another owner, a change or the page could end.
   * A waiting or later workspace lock fails ECANCELED instead of waiting. A blocked or later file
   * lock wait, the page's or a guest's, is interrupted with EINTR; a guest whose lane disposal then
   * retires sees OWNER_LOST instead. A takeover consent the page has not decided is declined, and no
   * later takeover request is joined. Every watch ends, settling each parked watch read and any
   * later read, and a later watch ends at once. Every mounted or retiring OPFS volume stops waiting
   * for a previous owner's handle, and later opens fail at once with `ECANCELED`, so no flush
   * disposal joins waits out the handoff budget. A parked volume's gate fails with `ECANCELED`, so
   * requests held there and later ones end. From then on every page request this kernel holds
   * is its own bounded work. Guest pipe, terminal and socket waits, which the page's own disposal
   * steps may still need, are interrupted at shutdown (`dispose`).
   */
  private async endParkedWaits(): Promise<void> {
    this.parkedWaitsEnded = true
    for (const disk of this.ownedDisks()) disk.abortHandoff?.()
    this.storagePark?.endWaits()
    this.transfers.endPipeWaits()
    this.lazyPaths.endParkedWaits()
    for (const ac of this.activeExecutableRequests.values()) ac.abort()
    this.activeExecutableRequests.clear()
    this.lifetime.abort(new VfsErrnoError(Errno.ECANCELED, "VFS Kernel Worker disposed"))
    this.engine.locks.interruptWaits()
    this.takeover?.endConsent()
    this.hostWatches.endAll()
    await this.remote.endWatches()
  }

  /** Whether `disk`'s workspace lock is held now: parking lets it go, a reattach takes it back. */
  private holdsWorkspaceLock(disk: MountedDiskHandle): boolean {
    if (!this.storagePark?.parked || !disk.parkable) return true
    return disk.parkable.lock.release !== undefined
  }

  /** Every disk this kernel still owns: mounted, or retiring after an unmount. */
  private ownedDisks(): MountedDiskHandle[] {
    return this.mountedDisks.concat(Array.from(this.retiringDisks.keys()))
  }

  private async joinAdmittedWork(): Promise<void> {
    while (this.hostOps.size > 0) await Promise.allSettled(Array.from(this.hostOps))
    await this.dispatcher.drain()
  }

  /**
   * Post a socket drop event numbered in `socketDrops`, then publish the number, both inside the
   * close that caused the drop, so the page's router holds a later call until it applied the
   * drop. A post that throws publishes nothing, so no call waits on an event the page never gets.
   */
  private postSocketDrop(type: "last-fd-closed" | "last-ref-drop", drop: LastRefDrop): void {
    const sequence = this.socketDrops.next()
    this.emitEvent?.({ type, drop, sequence })
    this.socketDrops.publish(sequence)
  }

  private async dispatchRequest(req: KernelWorkerRequest): Promise<HandledRequest> {
    if (req.type === KernelRequestType.INIT) {
      this.page.stage(req.config.mounts)
      this.initPromise = this.init(req.config)
      try {
        await this.initPromise
      } finally {
        this.page.discardStaged()
      }
      const result: KernelWorkerInitResult = {
        value: this.rootBackend ? { rootBackend: this.rootBackend } : {},
        mounts: this.engine.listMounts(),
      }
      return { response: { id: req.id, ok: true, result } }
    }
    if (req.type === KernelRequestType.DISPOSE) {
      await this.dispose()
      return { response: { id: req.id, ok: true } }
    }
    if (req.type === KernelRequestType.END_PARKED_WAITS) {
      await this.endParkedWaits()
      return ok(req.id)
    }
    // An answer settles a request the kernel already made, whatever state it is in now.
    if (req.type === KernelRequestType.ANSWER_PAGE_REQUEST) {
      this.page.answered(req.request, req.answer)
      return ok(req.id)
    }
    if (!this.initialized && this.initPromise) {
      await this.initPromise
    }
    if (!this.initialized || this.disposed) {
      throw new VfsErrnoError(Errno.EBADF, "VFS Kernel Worker is not active")
    }
    // A failed, already-committed unmount can reconcile while takeover drains.
    if (req.type === KernelRequestType.MOUNT_LIST) return ok(req.id, this.engine.listMounts())
    if (this.takeover?.takenOver) throw new VfsErrnoError(Errno.EIO, "Workspace was taken over")
    if (req.type === KernelRequestType.DRAIN) {
      await this.joinAdmitted()
      return { response: { id: req.id, ok: true } }
    }
    if (isSpecRequest(req)) return this.dispatchSpecRequest(req)
    if (isSocketReservationRequest(req)) return this.socketReservations.dispatch(req)
    if (isSocketTransferRequest(req)) return this.transfers.dispatch(req)
    if (isSocketScopeRequest(req)) return this.socketScopes.dispatch(req)
    return this.dispatchHostRequest(req)
  }

  /** Spec §12 runtime surface: roots and their objects, mounts, reconcile, view ports. */
  private async dispatchSpecRequest(req: SpecRequest): Promise<HandledRequest> {
    switch (req.type) {
      case KernelRequestType.ROOT_OPEN:
        return this.remoteReply(
          req.id,
          this.remote.encode(await this.openPublicRoot(req.path, req.options)),
        )
      case KernelRequestType.OBJECT_CALL:
        return this.remoteReply(req.id, await this.remote.call(req.handle, req.method, req.args))
      case KernelRequestType.OBJECT_RELEASE:
        this.remote.release(req.handle)
        return ok(req.id)
      case KernelRequestType.RECONCILE:
        return ok(req.id, await this.reconcile(req.volume, req.operation))
      case KernelRequestType.MOUNT_ADD:
        return ok(req.id, this.withMounts(await this.mountSpec(req.spec)))
      case KernelRequestType.MOUNT_BIND:
        return ok(req.id, this.withMounts(await this.bindRoot(req.source, req.at, req.readOnly)))
      case KernelRequestType.MOUNT_REMOVE:
        return this.unmountReply(req)
      case KernelRequestType.VIEW_PORT:
        await this.openViewPort(req)
        return ok(req.id)
    }
  }

  private remoteReply(id: number, value: RemoteValue): HandledRequest {
    if (value.kind !== "remote") return ok(id, value)
    return ok(id, value, () => this.remote.discardUndelivered(value))
  }

  private async dispatchHostRequest(req: HostRequest): Promise<HandledRequest> {
    switch (req.type) {
      case KernelRequestType.ADMIT_LANE:
        return this.admitLane(req.id, req.contextKey, req.caller)
      case KernelRequestType.SERVE_KERNEL_ENDPOINTS:
        this.endpointHolds.serve()
        return ok(req.id)
      case KernelRequestType.ATTACH_LANE: {
        let registered = false
        try {
          const { view } = this.supervisor.registerExternalLane(req.laneId, req.sab)
          registered = true
          const caller: CallerContext = {
            ...(req.caller ?? HOST_CREATE_CALLER),
            contextKey: req.contextKey,
          }
          const opts = {
            caller,
            generation: req.generation,
            creator: req.creator,
            rootPid: req.rootPid,
            ...(req.slotTable ? { slotTable: req.slotTable } : {}),
            ...(req.park ? { park: req.park } : {}),
          }
          const attached = await this.dispatcher.attachLaneSettled(view, req.doorbellPort, opts)
          const undo = attached ? () => this.dispatcher.detachLaneSettled(req.laneId) : undefined
          return ok(req.id, undefined, undo)
        } catch (err) {
          req.doorbellPort.close()
          if (registered) await this.dispatcher.detachLaneSettled(req.laneId)
          throw err
        }
      }
      case KernelRequestType.DETACH_LANE:
        await this.dispatcher.detachLaneSettled(req.laneId, { releasePin: req.releasePin })
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.INIT_PROCESS_CWD: {
        const caller: CallerContext = {
          ...(req.caller ?? HOST_CREATE_CALLER),
          contextKey: req.contextKey,
        }
        return ok(req.id, await this.spawns.handle({ ...req, caller }, 0))
      }
      case KernelRequestType.COMMIT_PROCESS_CWD:
      case KernelRequestType.ROLLBACK_PROCESS_CWD:
        return ok(req.id, await this.spawns.handle(req, 0))
      case KernelRequestType.RESERVE_EXEC: {
        const result = await this.spawns.handle(req, 0)
        return ok(req.id, result, () => this.processTable.exitProcess(req.childContextKey))
      }
      case KernelRequestType.POPULATE_EXEC:
      case KernelRequestType.ATTACH_SPAWNED_LANE:
      case KernelRequestType.PUBLISH_PROCESS:
      case KernelRequestType.PUBLISH_IMAGE:
      case KernelRequestType.FENCE_SPAWN_LANE:
        return ok(req.id, await this.spawns.handle(req, 0))
      case KernelRequestType.SET_TTY_TABLE:
        if (req.buffer && !this.processTable.isRetired(req.contextKey)) {
          this.ttyTables.set(req.contextKey, ensureTtyTableBootTime(req.buffer, bootEpochNs()))
        } else {
          this.ttyTables.delete(req.contextKey)
        }
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.SET_PROCESS_DIRECTORY:
        await this.procfs.setDirectory(req.root, req.directory)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.SOCKET_EPOLL_WAKE:
        this.dispatcher.epoll.notifySocketWakes(req.entries)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.NOTIFY_EPOLL_SIGNAL:
        this.dispatcher.epoll.notifySignalPublished(req.pid, req.signal)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.NOTIFY_EPOLL_TTY:
        this.dispatcher.epoll.notifyTtyTransition()
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.RETIRE_CONTEXT:
      case KernelRequestType.EXIT_PROCESS: {
        const exitingPid =
          req.type === KernelRequestType.EXIT_PROCESS
            ? this.processTable.getProcess(req.contextKey)?.taskPid
            : undefined
        if (req.type === KernelRequestType.EXIT_PROCESS && req.keepProducerMemory) {
          this.dispatcher.deferProducerRetire(req.contextKey)
        }
        await this.spawns.handle(req, 0)
        if (exitingPid !== undefined && exitingPid > 0) {
          this.dispatcher.epoll.retireProcessSignals(exitingPid)
        }
        // The acknowledgement proves no request of the process can still write its lanes.
        await this.dispatcher.processExitSettled(req.contextKey)
        return { response: { id: req.id, ok: true } }
      }
      case KernelRequestType.DETACH_PRODUCER_MEMORY:
      case KernelRequestType.OPEN_READ_FILE_HANDLE:
      case KernelRequestType.RETAIN_READ_FILE_HANDLE:
      case KernelRequestType.CLOSE_READ_FILE_HANDLE:
      case KernelRequestType.READ_RECTS:
      case KernelRequestType.OPEN_READ_RECTS_PORT:
        return this.sharedOps.handle(req)
      case KernelRequestType.ATTACH_AUTHORITY_LANE:
        await this.spawns.handle(req, 0)
        return ok(req.id, undefined, async () => {
          await this.spawns.handle(
            { type: KernelRequestType.FENCE_SPAWN_LANE, id: req.id, laneId: req.laneId },
            0,
          )
        })
      case KernelRequestType.STAT: {
        const st = await this.engine.statPath(encodeBytePath(req.path), {
          follow: req.follow ?? true,
        })
        return { response: { id: req.id, ok: true, result: st } }
      }
      case KernelRequestType.READ_FILE: {
        const bytes = await readWholeFile(this.engine, req.path, req.maxBytes)
        return { response: { id: req.id, ok: true, result: bytes } }
      }
      case KernelRequestType.WRITE_FILE:
        return ok(req.id, await this.handleWriteFileRequest(req))
      case KernelRequestType.CHMOD:
        await this.engine.chmodPath(req.path, req.mode, ROOT_CALLER)
        return ok(req.id)
      case KernelRequestType.MKDIR: {
        await mkdirPath(this.engine, req.path, req.recursive ?? false, req.mode ?? 0o755)
        return { response: { id: req.id, ok: true } }
      }
      case KernelRequestType.UNLINK: {
        await unlinkPath(this.engine, req.path)
        return { response: { id: req.id, ok: true } }
      }
      case KernelRequestType.RMDIR: {
        await rmdirPath(this.engine, req.path)
        return { response: { id: req.id, ok: true } }
      }
      case KernelRequestType.REMOVE: {
        await removePath(
          this.engine,
          req.path,
          req.recursive ?? false,
          req.ifContent,
          req.ifIdentity,
          req.ifContentVersion,
        )
        return { response: { id: req.id, ok: true } }
      }
      case KernelRequestType.RENAME: {
        await renamePath(this.engine, req.from, req.to)
        return { response: { id: req.id, ok: true } }
      }
      case KernelRequestType.LOOKUP:
        return ok(req.id, await lookupPath(this.engine, req.path))
      case KernelRequestType.LIST_FILES: {
        const files = await listFilesRecursive(this.engine, req.path)
        return { response: { id: req.id, ok: true, result: files } }
      }
      case KernelRequestType.READLINK: {
        const target = await readlinkPath(this.engine, req.path)
        return { response: { id: req.id, ok: true, result: target } }
      }
      case KernelRequestType.RESOLVE_PATH: {
        const resolved = await resolvePath(this.engine, req.path)
        return { response: { id: req.id, ok: true, result: resolved } }
      }
      case KernelRequestType.ACQUIRE_EXECUTABLE_LEASE:
        return this.runCancellableExecutableRequest(req.id, (signal) =>
          this.executableLeases.acquire(req.id, req.path, req.cwd, signal),
        )
      case KernelRequestType.READ_EXECUTABLE_LEASE:
        return this.executableLeases.read(req.id, req.leaseId, req.maxBytes)
      case KernelRequestType.RELEASE_EXECUTABLE_LEASE:
        await this.executableLeases.release(req.leaseId)
        return ok(req.id)
      case KernelRequestType.PROBE_EXECUTABLE:
        return ok(
          req.id,
          await this.runCancellableExecutableRequest(req.id, (signal) =>
            this.executableLeases.probe(req.path, req.cwd, signal),
          ),
        )
      case KernelRequestType.CANCEL_EXECUTABLE_REQUEST:
        this.activeExecutableRequests.get(req.requestId)?.abort()
        return ok(req.id)
      case KernelRequestType.REGISTER_LAZY_PATHS:
        this.lazyPaths.register(req.registrationId, {
          paths: req.paths,
          ...(req.prefixes !== undefined ? { prefixes: req.prefixes } : {}),
        })
        this.supervisor.bumpNamespaceEpoch()
        return ok(req.id)
      case KernelRequestType.MARK_LAZY_PATHS_MATERIALIZED:
        this.lazyPaths.markMaterialized(req.registrationId, {
          ...(req.paths !== undefined ? { paths: req.paths } : {}),
          ...(req.prefixes !== undefined ? { prefixes: req.prefixes } : {}),
        })
        this.supervisor.bumpNamespaceEpoch()
        return ok(req.id)
      case KernelRequestType.UNREGISTER_LAZY_PATHS:
        this.lazyPaths.unregister(req.registrationId)
        return ok(req.id)
      case KernelRequestType.STAT_FILE_IDENTITY:
        return ok(req.id, await this.engine.statFileIdentity(req.path))
      case KernelRequestType.MATCH_FILE_CONTENT:
        validateMatchFileRequest(req)
        return ok(
          req.id,
          await this.engine.matchFileContent(req.path, req.expected, req.ifRevisions),
        )
      case KernelRequestType.SYMLINK: {
        await symlinkPath(this.engine, req.target, req.path)
        return { response: { id: req.id, ok: true } }
      }
      case KernelRequestType.WATCH_OPEN: {
        const watchId = await this.hostWatches.open(req.path, req.recursive ?? true)
        return ok(req.id, watchId, () => this.hostWatches.close(watchId))
      }
      case KernelRequestType.WATCH_CLOSE: {
        await this.hostWatches.close(req.watchId)
        return { response: { id: req.id, ok: true } }
      }
      case KernelRequestType.SYNC:
        return ok(req.id, await this.engine.syncAll())
      case KernelRequestType.PARK_STORAGE:
        return ok(req.id, await (await this.storageParkLoaded()).park())
      case KernelRequestType.REATTACH_STORAGE:
        await (await this.storageParkLoaded()).reattach()
        return ok(req.id)
    }
    // Every known request has returned by now; a page speaking another protocol is refused.
    const exhaustive: never = req
    const unknown: { readonly type: string } = exhaustive
    throw new VfsErrnoError(Errno.ENOTSUP, `Unknown kernel request ${unknown.type}`)
  }

  private async openPublicRoot(path: BytePath, options?: RootOptions): Promise<RootedFilesystem> {
    const inner = await this.engine.openRoot(path, options ?? {})
    return this.wrapRoot(inner)
  }

  private async wrapRoot(inner: VfsRootedFilesystem): Promise<PublicRootedHandle> {
    const driver = this.engine.getDriverForMount(inner.mountId)
    if (!driver) {
      await inner.close()
      throw new VfsErrnoError(Errno.ENOENT, `Mount driver unavailable for ${inner.mountId}`)
    }
    let receipts = this.receipts.get(inner.volume)
    if (!receipts) {
      receipts = new Map()
      this.receipts.set(inner.volume, receipts)
    }
    return new PublicRootedHandle(this.ownerId, this.engine, inner, driver, receipts)
  }

  private async reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult> {
    const stored = this.receipts.get(volume)?.get(operation)
    if (stored) return { status: "committed", receipt: stored }
    const mount = this.engine.listMounts().find((info) => info.volume === volume)
    const driver = mount ? this.engine.getDriverForMount(mount.id) : undefined
    if (!driver) return { status: "unknown", reason: "unavailable" }
    return reconcileOperationOnDriver(volume, driver, operation)
  }

  private withMounts(value: MountInfo): readonly MountInfo[] {
    // The first row is the mutation's result, followed by the current table.
    return [value].concat(this.engine.listMounts())
  }

  private mountSpec(spec: MountSpec): Promise<MountInfo> {
    const base = {
      at: bytePathText(spec.at),
      ...(spec.createMountPoint !== undefined ? { createMountPoint: spec.createMountPoint } : {}),
    }
    if (spec.type !== DriverKind.DISKFS) {
      const mount = { ...spec, ...base }
      checkHostMounts([mount], this.hostDirectories)
      return this.mountOne(mount, this.config)
    }
    return this.mountDiskfs(
      {
        ...base,
        type: DriverKind.DISKFS,
        workspace: spec.workspace,
        catalog: true,
        ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
        ...(spec.noexec !== undefined ? { noexec: spec.noexec } : {}),
        ...(spec.nodev !== undefined ? { nodev: spec.nodev } : {}),
      },
      this.config,
    )
  }

  private ownedRoot(handle: number): ReturnType<typeof getOwnedRootedInternals> {
    const internals = getOwnedRootedInternals(
      this.remote.get(handle) as RootedFilesystem,
      this.ownerId,
    )
    if (internals.isClosed()) throw new VfsErrnoError(Errno.EBADF, "Root is closed")
    return internals
  }

  private bindRoot(source: number, at: BytePath, readOnly: boolean): Promise<MountInfo> {
    return this.engine.bindMount(this.ownedRoot(source).inner, at, { readOnly })
  }

  private async unmountReply(
    req: Extract<KernelWorkerRequest, { type: typeof KernelRequestType.MOUNT_REMOVE }>,
  ): Promise<HandledRequest> {
    const existed = this.engine.getDriverForMount(req.mountId) !== undefined
    try {
      await this.unmountById(req.mountId, req.detach ?? false)
    } catch (error) {
      if (existed && !this.engine.getDriverForMount(req.mountId)) {
        return { response: { ...formatErrorResponse(req.id, error), mountTableChanged: true } }
      }
      throw error
    }
    return ok(req.id, this.engine.listMounts())
  }

  /**
   * The last unmount of a disk volume commits before its driver releases, so an acknowledged
   * visible write survives. A volume still held by a detached mount's open reference keeps its
   * disk until that reference retires the driver; only then do the disk and its I/O transport
   * close. Only an unmount that released the driver itself waits for the disk to close: one
   * that left it to a detached reference returns at once, and `dispose` closes what remains.
   */
  private async unmountById(mountId: string, detach: boolean): Promise<void> {
    const driver = this.engine.getDriverForMount(mountId)
    const mounted = this.mountedDisks.find((disk) => disk.driver === driver)
    const commit = mounted ? () => mounted.driver.sync(0n).then(() => {}) : undefined
    const unmounting = this.engine.unmount(mountId, {
      detach,
      ...(commit ? { beforeDriverRelease: commit } : {}),
    })
    if (!mounted) return unmounting
    return unmounting.then(
      () => this.retireUnmountedDisk(mounted, !detach),
      async (error: unknown) => {
        // The mount can disappear before the driver's close reports its error.
        await this.retireUnmountedDisk(mounted, true).catch(() => {})
        throw error
      },
    )
  }

  private async retireUnmountedDisk(
    mounted: MountedDiskHandle,
    waitForClose: boolean,
  ): Promise<void> {
    let retired = this.retiringDisks.get(mounted)
    if (!retired) {
      const index = this.mountedDisks.indexOf(mounted)
      if (index === -1 || this.isMounted(mounted.driver)) return
      this.mountedDisks.splice(index, 1)
      retired = mounted.driver
        .whenReleased()
        .then(() => mounted.closeDisk())
        .finally(() => this.retiringDisks.delete(mounted))
      this.retiringDisks.set(mounted, retired)
    }
    if (waitForClose && mounted.driver.isReleased) return retired
    void retired.catch(() => {})
  }

  private isMounted(driver: DiskfsDriver): boolean {
    return this.engine
      .listMounts()
      .some((info) => this.engine.getDriverForMount(info.id) === driver)
  }

  /** Answer on `req.port`: a filesystem port bound directly to the granted root, or the refusal. */
  private async openViewPort(
    req: Extract<KernelWorkerRequest, { readonly type: typeof KernelRequestType.VIEW_PORT }>,
  ): Promise<void> {
    if (req.root === undefined) {
      req.port.postMessage({ kind: ViewPortMessageKind.Opened } satisfies ViewPortReply)
      return
    }
    let discard: (() => Promise<void>) | undefined
    let unsentPort: MessagePort | undefined
    try {
      const internals = this.ownedRoot(req.root)
      // A tree stage keeps its own engine and resolves its external links itself, so a view
      // bound to its inner root would bypass both.
      if (internals.engine !== this.engine) {
        throw new VfsErrnoError(
          Errno.EBADF,
          "Cannot grant a RuntimeView from a staging or foreign RootedFilesystem",
        )
      }
      const viewId = `view-${this.nextViewId++}`
      const { clientPort } = this.viewHost.openScopedViewFromRoot(viewId, internals.inner, {
        readOnly: !req.writable,
        caller: ROOT_CALLER,
      })
      unsentPort = clientPort
      // The view ends when its root closes or the page revokes it, whichever comes first.
      const unsubscribe = internals.onClose(() => {
        void discard?.()
      })
      discard = async () => {
        unsubscribe()
        req.port.onmessage = null
        req.port.close()
        await this.viewHost.revokeView(viewId)
      }
      req.port.onmessage = (event: MessageEvent<ViewPortRevoke | null>) => {
        if (event.data?.kind === ViewPortMessageKind.Revoke) void discard?.()
      }
      req.port.postMessage(
        { kind: ViewPortMessageKind.Opened, fsPort: clientPort } satisfies ViewPortReply,
        [clientPort],
      )
    } catch (err) {
      unsentPort?.close()
      req.port.postMessage({
        kind: ViewPortMessageKind.Refused,
        message: err instanceof Error ? err.message : String(err),
      } satisfies ViewPortReply)
      req.port.close()
      await discard?.()
    }
  }

  private async init(config: KernelWorkerInitConfig & OwnedKernelControls): Promise<void> {
    if (this.initialized)
      throw new VfsErrnoError(Errno.EBUSY, "VFS Kernel Worker already initialized")
    if (config.mounts.length === 0) {
      throw new VfsErrnoError(Errno.EINVAL, "VFS Kernel Worker init requires at least a '/' mount")
    }
    this.config = config
    if (config.eventNotify !== undefined) {
      this.dispatcher.setEventNotify(config.eventNotify)
    }
    if (config.bootEpochNs !== undefined) installBootEpoch(config.bootEpochNs)
    if (config.tmpfsBytes !== undefined) this.tmpfsBudget = new TmpfsBudget(config.tmpfsBytes)
    validateKernelMemory(config)
    const mounts = config.mounts
    checkHostMounts(mounts, this.hostDirectories)
    for (const spec of mounts) {
      if (spec.type === DriverKind.DISKFS) diskWorkspaceId(spec)
    }
    try {
      for (const spec of mounts) {
        await this.mountOne(spec, config)
      }
      if (!mounts.some((m) => m.at === "/tmp")) {
        await mkdirPath(this.engine, "/tmp", true, 0o1777).catch(() => {})
      }
      if (this.startupLoss) throw this.startupLoss.error
    } catch (error) {
      const loss = this.startupLoss
      const failure = await this.retireFailedInit(loss?.error ?? error)
      if (loss?.reason) this.failedInitLoss = { reason: loss.reason, message: failure.message }
      throw failure
    }
    this.initialized = true
  }

  /** Let go of what a failed `init` mounted; returns `failure`, naming a cleanup that failed too. */
  private async retireFailedInit(failure: unknown): Promise<Error> {
    if (this.startupLoss) await closeDisks(this.mountedDisks, this.retiringDisks)
    try {
      await this.retireHostMounts()
    } catch (cleanup) {
      const message = `${String(failure)} (host cleanup failed: ${String(cleanup)})`
      if (isVfsErrnoError(failure)) return new VfsErrnoError(failure.errno, message)
      return new AggregateError([failure, cleanup], message)
    }
    return failure instanceof Error ? failure : new Error(String(failure))
  }

  private async mountOne(
    spec: KernelWorkerMountConfig,
    config: KernelWorkerInitConfig,
  ): Promise<MountInfo> {
    if (spec.type === DriverKind.TMPFS) {
      const driver = new TmpfsDriver({
        volumeId: `tmpfs:${spec.at}`,
        budget: this.tmpfsBudget,
        uid: DEFAULT_GUEST_UID,
        gid: DEFAULT_GUEST_GID,
        ...(spec.maxBytes !== undefined ? { maxBytes: spec.maxBytes } : {}),
        ...(spec.rootMode !== undefined ? { rootMode: spec.rootMode } : {}),
      })
      return this.engine.mount({
        at: spec.at,
        driver,
        type: DriverKind.TMPFS,
        noexec: spec.noexec ?? false,
        createMountPoint: spec.createMountPoint ?? spec.at !== "/",
      })
    }
    if (spec.type === DriverKind.PROCFS || spec.type === DriverKind.DEVFS) {
      const driver =
        spec.type === DriverKind.PROCFS
          ? new ProcfsDriver(this.procfs, {
              system: kernelProcfsSystem(bootClock, this.processTable.systemInfo, config),
            })
          : new DevfsDriver({
              bootTimeNs: bootEpochNs(),
              ttyTable: (caller) => this.ttyTables.get(caller.contextKey),
            })
      return this.engine.mount({
        at: spec.at,
        driver,
        type: spec.type,
        createMountPoint: spec.createMountPoint ?? true,
      })
    }
    if (spec.type === DriverKind.HOST) {
      return this.hostDirectories!.mount(this.engine, spec, this.lifetime.signal)
    }
    if (spec.type === DriverKind.DISKFS) return this.mountDiskfs(spec, config)
    throw new VfsErrnoError(Errno.EINVAL, "Unknown mount type")
  }

  private async retireHostMounts(): Promise<void> {
    if (!this.hostDirectories) return
    await this.engine.retireHostMounts()
    // A watch can drop the last detached reference before retirement sees the node.
    await this.hostDirectories.drain()
  }

  /** A diskfs mount waits while storage is parked, so it never holds a lock while parked. */
  private async mountDiskfs(
    spec: KernelWorkerMountConfig,
    config: KernelWorkerInitConfig,
  ): Promise<MountInfo> {
    this.diskMountsUnderWay += 1
    try {
      await this.storagePark?.admitMount()
      return await this.mountAdmittedDiskfs(spec, config)
    } finally {
      this.diskMountsUnderWay -= 1
    }
  }

  private async mountAdmittedDiskfs(
    spec: KernelWorkerMountConfig,
    config: KernelWorkerInitConfig,
  ): Promise<MountInfo> {
    const workspace = diskWorkspaceId(spec)
    // A takeover holding mounts refuses a new one before it waits on any workspace lock.
    if (this.mountsHeld) throw new VfsErrnoError(Errno.EBUSY, "Workspaces are being handed over")
    const createMountPoint = spec.createMountPoint ?? spec.at !== "/"
    const parsed = await this.engine.prepareMount(spec.at, createMountPoint)
    if (this.mountsHeld) throw new VfsErrnoError(Errno.EBUSY, "Workspaces are being handed over")
    const openSignal = this.openCancelSignal()
    const report = this.startupStageReport()
    const { target, releaseLock } = await this.lockDisk(
      workspace,
      spec,
      config,
      openSignal,
      (id) => this.page.completeCatalogPublication(id, openSignal),
      report && (() => report({ stage: RuntimeStartupStage.LockWaiting })),
    )
    report?.({ stage: RuntimeStartupStage.LockAcquired })
    let opened: OpenedDisk | undefined
    let driver: DiskfsDriver | undefined
    let openingDriver: Promise<DiskfsDriver> | undefined
    const onBootstrapAbort = () => {
      opened?.abort?.(abortError(openSignal, "Diskfs bootstrap cancelled"))
    }
    try {
      if (createMountPoint) await this.engine.createMountPoint(spec.at, parsed)
      if (spec.opfs && (this.openDisk || target.backend !== StorageBackend.OPFS))
        this.page.discard(spec.opfs)
      const open = this.openDisk ?? this.openOpfsDisk
      opened = await open.call(
        this,
        workspace,
        target.create,
        spec,
        openSignal,
        releaseLock,
        report && ((detail) => report({ stage: RuntimeStartupStage.StorageHandoff, detail })),
      )
      const disk = opened.disk
      openSignal.addEventListener("abort", onBootstrapAbort, { once: true })
      try {
        if (openSignal.aborted) onBootstrapAbort()
        openingDriver = DiskfsDriver.open(disk, {
          volumeId: diskVolumeId(workspace),
          formatIfEmpty: target.create,
          uid: DEFAULT_GUEST_UID,
          gid: DEFAULT_GUEST_GID,
        })
        driver = await raceAbort(openingDriver, openSignal, "Diskfs bootstrap cancelled")
      } finally {
        openSignal.removeEventListener("abort", onBootstrapAbort)
      }
      if (this.disposed || openSignal.aborted) {
        throw new VfsErrnoError(Errno.ECANCELED, "VFS Kernel Worker disposed")
      }
      // A takeover holding mounts refuses one not attached yet, and waits for one attaching now.
      // An open that started before the hold stops short of attaching.
      if (this.mountsHeld) throw new VfsErrnoError(Errno.EBUSY, "Workspaces are being handed over")
      const abortHandoff = opened.abortHandoff
      const parkable = opened.storage && { ...opened.storage, workspace, spec, driver }
      const mounted = {
        workspace,
        driver,
        closeDisk: opened.close,
        abortHandoff: () => abortHandoff?.(),
        parkable,
      }
      const attaching = this.attachDiskfs(spec, driver, parsed).then((info) => {
        this.mountedDisks.push(mounted)
        return info
      })
      this.attachingMounts.add(attaching)
      const info = await attaching.finally(() => this.attachingMounts.delete(attaching))
      opened.endStartup?.()
      report?.({ stage: RuntimeStartupStage.StorageReady })
      // The canonical mount point: `//` is the root too.
      if (info.at.length === 1 && info.at[0] === 0x2f) this.rootBackend = target.backend
      this.serveTakeover()
      return info
    } catch (error) {
      if (!driver && openSignal.aborted) onBootstrapAbort()
      if (driver) await driver.release().catch(() => {})
      else
        void openingDriver?.then(
          (late) => late.release().catch(() => {}),
          () => {},
        )
      await opened?.close().catch(() => {})
      releaseLock?.()
      throw error
    }
  }

  private openCancelSignal(): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, this.takeoverLockWaits.signal])
  }

  /** Mounts during `init` tell the page their startup stages; later mounts report none. */
  private startupStageReport(): StartupStageReport | undefined {
    if (this.initialized) return undefined
    return (event) => this.emitEvent?.({ type: STARTUP_STAGE_EVENT, ...event })
  }

  private openOpfsDisk(
    workspace: string,
    create: boolean,
    spec: KernelWorkerMountConfig,
    openSignal: AbortSignal,
    releaseLock: (() => void) | undefined,
    onHandoffWait?: (detail: StorageErrorDetail) => void,
  ): Promise<OpenedDisk> {
    return openOpfsVolume(this.opfsVolumeHost(), {
      workspace,
      create,
      spec,
      openSignal,
      releaseLock,
      onHandoffWait,
    })
  }

  private opfsVolumeHost(): OpfsVolumeHost {
    return {
      page: this.page,
      ownerRuntimeId: this.config.ownerRuntimeId,
      handoffMs: this.config.handoffTimeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS,
      accept: (leaseId) => this.emitEvent?.({ type: OpfsLeaseEvent.ACCEPT, leaseId }),
      retiring: (closeDisk) =>
        Array.from(this.retiringDisks.keys()).some((item) => item.closeDisk === closeDisk),
      lost: (error, reason) => {
        if (this.initialized) {
          this.reportOwnerLost(error.message, reason)
          return
        }
        // A startup mount still waiting on a workspace lock fails with the same error.
        this.startupLoss ??= reason ? { error, reason } : { error }
        this.lifetime.abort(error)
      },
    }
  }

  /** Tell the page its runtime lost authority; it fences calls, lanes and watches. */
  private reportOwnerLost(message: string, reason?: OwnerLossReason): void {
    if (this.disposed) return
    this.emitEvent?.({ type: "owner-lost", message, ...(reason ? { reason } : {}) })
  }

  /**
   * Report the storage loss that failed `init`, unless a takeover already reported the runtime lost.
   * A report that cannot be sent leaves the reply to say why `init` failed.
   */
  private reportFailedInitLoss(): void {
    if (!this.failedInitLoss || this.takeover?.takenOver) return
    const { message, reason } = this.failedInitLoss
    try {
      this.reportOwnerLost(message, reason)
    } catch {}
  }

  /** The storage park coordinator, loaded with the first park: a kernel that never parks skips it. */
  private storageParkLoaded(): Promise<StoragePark> {
    this.storageParkLoading ??= import("../ownership/storage-park.js").then(({ StoragePark }) => {
      const park = new StoragePark({
        volumes: () =>
          this.ownedDisks().flatMap((mounted) => (mounted.parkable ? [mounted.parkable] : [])),
        mounting: () => this.diskMountsUnderWay > 0,
        handingOver: () => this.mountsHeld,
        relock: (volume, signal) => this.relockDisk(volume, signal),
        lost: (loss) => this.reportOwnerLost(loss.message, loss.reason),
        budgetMs: this.parkBudgetMs,
        shutdown: this.lifetime.signal,
      })
      if (this.parkedWaitsEnded) park.endWaits()
      this.storagePark = park
      return park
    })
    return this.storageParkLoading
  }

  /** Take a parked volume's lock again only if it is free and its workspace is still eligible. */
  private async relockDisk(
    volume: ParkableVolume,
    signal: AbortSignal,
  ): Promise<(() => void) | undefined> {
    const config = { ...this.config, onBusy: WorkspaceBusy.ERROR, reloadGraceMs: 0 }
    const { releaseLock } = await this.lockDisk(
      volume.workspace,
      volume.spec,
      config,
      signal,
      (id) => this.page.completeCatalogPublication(id, signal),
    )
    return releaseLock
  }

  /**
   * Answer `workspaces.requestTakeover` for every workspace this kernel mounts. A disposing
   * kernel answers none: a mount finishing during disposal starts no responder.
   */
  private serveTakeover(): void {
    if (this.disposed || this.parkedWaitsEnded) return
    this.takeover ??= WorkspaceTakeover.serve({
      // A parked volume holds no workspace lock: the lock's next holder answers instead. One a
      // reattach has locked again is this kernel's while its reopen finishes.
      ownedDisks: () => this.ownedDisks().filter((disk) => this.holdsWorkspaceLock(disk)),
      // A runtime still starting cannot checkpoint through its filesystem: it is not asked.
      releaseDeadline: () => {
        const timeoutMs = this.config?.releaseTimeoutMs
        return this.initialized && timeoutMs !== undefined ? Date.now() + timeoutMs : undefined
      },
      holdMounts: (expiresAt) => {
        this.mountsHeld = true
        this.storagePark?.handOver()
        return settleBefore(Promise.allSettled(this.attachingMounts), expiresAt)
      },
      askRelease: (workspaces, expiresAt, ended) =>
        askPageRelease(this.emitEvent, workspaces, expiresAt, ended),
      quiesce: () => this.quiesceForTakeover(),
      resume: () => {
        this.mountsHeld = false
        // Only a quiesce aborts the lock waits; a declined consent leaves waiting mounts on theirs.
        if (this.takeoverLockWaits.signal.aborted) this.takeoverLockWaits = new AbortController()
        this.dispatcher.sealAdmission(false)
      },
      closeDisks: () => closeDisks(this.mountedDisks, this.retiringDisks),
      reportLost: async (message) => {
        this.reportOwnerLost(message)
      },
    })
  }

  private async runCancellableExecutableRequest<T>(
    reqId: number,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const ac = new AbortController()
    if (this.parkedWaitsEnded || this.disposed) ac.abort()
    this.activeExecutableRequests.set(reqId, ac)
    try {
      return await run(ac.signal)
    } finally {
      this.activeExecutableRequests.delete(reqId)
    }
  }

  /** Revoked views stay revoked even when the takeover's commit then fails. */
  private async quiesceForTakeover(): Promise<void> {
    this.dispatcher.sealAdmission(true)
    await this.viewHost.revokeAll()
    await this.remote.closeWatches()
    this.takeoverLockWaits.abort(new VfsErrnoError(Errno.ECANCELED, "Workspace taken over"))
    this.lazyPaths.abortActive(Errno.ECANCELED, "Workspace taken over")
    for (const ac of this.activeExecutableRequests.values()) ac.abort()
    this.dispatcher.interruptActiveRequests()
    // A startup the takeover cancelled settles before anything commits.
    if (!this.initialized) await this.initPromise?.catch(() => {})
    await this.joinAdmitted()
  }

  private attachDiskfs(
    spec: KernelWorkerMountConfig,
    driver: DiskfsDriver,
    parsed: ParsedBytePath,
  ): Promise<MountInfo> {
    return this.engine.mount(
      {
        at: spec.at,
        driver,
        type: DriverKind.DISKFS,
        readOnly: spec.readOnly ?? false,
        noexec: spec.noexec ?? false,
        nodev: spec.nodev ?? false,
        createMountPoint: false,
      },
      ROOT_CALLER,
      parsed,
    )
  }

  private admitLane(
    reqId: number,
    contextKey: ContextKey,
    caller: CallerContext = { ...HOST_CREATE_CALLER, contextKey },
  ): HandledRequest {
    const laneCaller: CallerContext = { ...caller, contextKey }
    const admitted = this.supervisor.admitLane()
    const channel = new MessageChannel()
    this.dispatcher.attachLane(admitted.view, channel.port1, { caller: laneCaller })
    return {
      response: {
        id: reqId,
        ok: true,
        result: {
          laneId: admitted.view.laneId,
          contextKey,
          sab: admitted.view.sab,
          doorbellPort: channel.port2,
          ownerEpoch: admitted.ownerEpoch,
          caller: laneCaller,
        },
      },
      transfer: [channel.port2],
      settle: async (delivered) => {
        if (delivered) return
        channel.port2.close()
        await this.dispatcher.detachLaneSettled(admitted.view.laneId)
      },
    }
  }

  get activeExecutableLeaseCount(): number {
    return this.executableLeases.size
  }

  private async handleWriteFileRequest(
    req: Extract<KernelWorkerRequest, { readonly type: typeof KernelRequestType.WRITE_FILE }>,
  ): Promise<{
    readonly durable: boolean
    readonly file?: FileIdentity
    readonly contentVersion?: ContentVersion
  }> {
    validateWriteFileRequest(req)
    if (req.ifContent !== undefined) {
      return replaceWholeFileIfMatches(
        this.engine,
        req.path,
        req.bytes,
        req.durable ?? false,
        req.ifContent,
        req.ifIdentity,
        req.ifContentVersion,
      )
    }
    if (req.programMarker) {
      const parent = req.path.slice(0, req.path.lastIndexOf("/"))
      await mkdirPath(this.engine, parent, true, 0o755, req.programMarker)
    }
    return writeWholeFile(this.engine, req)
  }

  /**
   * Seal admission, interrupt guest requests still waiting, join every admitted host and guest
   * request, then release descriptors, run the final persistence barrier and close the disks.
   * Barrier and close failures reject.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    // The page answers until it disposes the kernel; from here on nothing waits for an answer.
    this.page.stop()
    // Fence takeover before anything async: a request arriving from here on is never joined.
    const takeoverClosed = this.takeover?.close()
    this.unsubAutoSync()
    if (this.bgSyncTimer !== undefined) {
      clearTimeout(this.bgSyncTimer)
      this.bgSyncTimer = undefined
    }
    const failures: unknown[] = []
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step()
      } catch (error) {
        failures.push(error)
      }
    }
    // Settle what never ends by itself first: waiting workspace locks and parked watches.
    await this.endParkedWaits()
    await attempt(() => this.spawns.releasePendingCwdTx())
    // A takeover under way closes the disks itself; its requesters hear before the channel shuts.
    await takeoverClosed
    // The page's own work is done. A guest still waiting on a pipe, terminal or socket waits on
    // another guest that no longer runs: interrupt it, as a runtime's suspension would end it.
    this.dispatcher.sealAdmission(true)
    this.dispatcher.interruptActiveRequests()
    await attempt(() => this.joinAdmitted())
    await this.executableLeases.releaseAll(attempt)
    await this.sharedOps.dispose(attempt)
    await this.remote.closeAll()
    await attempt(() => this.viewHost.revokeAll())
    await attempt(() => this.transfers.closeAll())
    await attempt(() => this.socketScopes.closeAll())
    this.socketReservations.dispose()
    await attempt(() => this.dispatcher.close())
    this.ttyTables.clear()
    this.procfs.clear()
    // A runtime taken over already committed and closed every disk. A parked one committed at
    // its park, and its volumes write no more.
    if (this.initialized && !this.takeover?.takenOver && !this.storagePark?.parked)
      await attempt(() => this.engine.syncAll())
    await attempt(() => this.retireHostMounts())
    failures.push(...(await closeDisks(this.mountedDisks, this.retiringDisks)))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, "VFS kernel disposal failed")
  }
}

/** Attach a `VfsKernelWorkerHost` to a Web Worker global scope or `MessagePort`. */
export function installVfsKernelWorker(
  scope: WorkerMessageScope,
  options?: KernelWorkerHostOptions,
): VfsKernelWorkerHost {
  const host = new VfsKernelWorkerHost((event, transfer) => {
    scope.postMessage(event, transfer ?? [])
  }, options)
  const post = (response: KernelWorkerResponse, transfer?: Transferable[]) => {
    scope.postMessage(response, transfer ?? [])
  }
  scope.onmessage = admitAfterExitLock(scope, (req) => {
    void host
      .handleRequest(req, (handled) => postPageReply(post, req, handled))
      .catch(reportPageReplyFailure)
  })
  return host
}
