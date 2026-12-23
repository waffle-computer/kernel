import { HostPathRequests, appendPage } from "./host/path-requests.js"
import { runtimeOpfsIoHost, type OpfsOwner } from "../diskfs/opfs-io-host.js"
import { OwnerLossReason, VfsError, wireVfsError } from "../runtime-error.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import type { ExecSelection } from "../kernel/exec-successor.js"
import { objectFreeze } from "../../proc/intrinsics/core.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import { LifetimeAnchors, lifetimeLocks } from "../../core/lifetime.js"
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { LastRefDrop } from "../kernel/ofd.js"
import type { ImageRecord } from "../kernel/image-record.js"
import type { TaskBinding } from "../kernel/task-binding.js"
import type { PipeReservation, PipeSharedHandle } from "../../proc/pipes.js"
import type {
  MountManager,
  MountSpec,
  OperationId,
  ReconcileResult,
  RootedFilesystem,
  RuntimeViewGrants,
} from "../public/types.js"
import { isContextKey, type CreatorLane } from "../transport/lane-layout.js"
import { DriverKind } from "../types.js"
import type {
  ContextKey,
  BytePath,
  CallerContext,
  MountInfo,
  RootOptions,
  SyncResult,
  VolumeId,
  PendingHandler,
} from "../types.js"
import {
  OpfsLeaseEvent,
  ViewPortMessageKind,
  type ViewPortReply,
  type ViewPortRevoke,
  STARTUP_STAGE_EVENT,
  type HostStartupStageNotification,
  type PageAnswer,
  type OpfsLease,
  ReplySendError,
  type AdmittedGuestLane,
  type KernelPipeRecipient,
  type ServedPipe,
  type SpawnedLaneReply,
  type PopulatedExec,
  type HostWatchNotification,
  isCellEvent,
  isLazyPathEvent,
  isPipeRingEvent,
  isProducerMemoryEvent,
  isSignalfdEvent,
  isSocketEpollEvent,
  isTerminalEvent,
  SignalfdEventType,
  SocketEpollEventType,
  type SignalfdEvent,
  type SocketEpollEvent,
  type KernelWorkerInitConfig,
  type KernelWorkerInitResult,
  type KernelWorkerNotification,
  type OwnedKernelInit,
  KERNEL_EXITED,
  type KernelExitLockMessage,
  KernelRequestType,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
  type PipeRingEvent,
  CellEventType,
  type CellEvent,
  PipeRingEventType,
  type RemoteValue,
  type WakeLaneKey,
  type WakeLaneRequest,
} from "./protocol.js"
import { WatchBatchKind } from "../../core/watch-batch-kind.js"
import { postSendsOrThrows } from "../../core/worker-post.js"
import type { ReadRectsRequest } from "../shared/read-rects.js"
import {
  handleProducerMemoryEvent,
  openReadRectsChannel,
  type ProducerMemoryHandler,
} from "./host-client-shared.js"
import type { HoldKernelLifetime } from "./exit-lock.js"
import { decodeWorkerError } from "./host/error-codec.js"
import { RemoteObjectClient } from "./remote-client.js"
import type {
  LazyPathMaterializer,
  LazyPathRegistration,
  LazyPathSpec,
} from "../transport/kernel-lazy-paths.js"
import { LazyPathsHost } from "./lazy-paths-host.js"
import type { PortViews, ViewExtras } from "../ownership/view-registry.js"

import type { SocketEpollWakeEntry, SocketEpollWatchResult } from "./socket-epoll-bridge.js"

type PageValue =
  | PipeSharedHandle
  | SharedArrayBuffer
  | OpfsLease
  | SocketEpollWatchResult
  | number
  | boolean
  | undefined

type MountMutation = DistributiveOmit<
  Extract<
    KernelWorkerRequest,
    { type: typeof KernelRequestType.MOUNT_ADD | "mountBind" | "mountRemove" }
  >,
  "id"
>

/** A socket drop event with its number in the kernel's drop sequence (`SocketDropSequence`). */
export type SocketDropListener = (drop: LastRefDrop, sequence: number) => void

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly onPart: ((value: unknown) => void) | undefined
  /** Settles a request this client abandons unanswered; `reject` otherwise. */
  readonly abandon?: (err: Error) => void
}

/**
 * How the kernel answered an authority lane's admission. `refused`: it answered no, or never
 * got the request, so it holds nothing under the lane. `lost`: no answer can come, whatever the
 * kernel did with it.
 */
export const LaneAdmission = objectFreeze({
  admitted: "admitted",
  refused: "refused",
  lost: "lost",
} as const)
export type LaneAdmission = (typeof LaneAdmission)[keyof typeof LaneAdmission]

interface KernelExitWatch {
  readonly name: string
  readonly withdraw: AbortController
}

interface KernelLifetimeWatch {
  readonly anchors: LifetimeAnchors
  readonly ready: ReturnType<typeof Promise.withResolvers<void>>
  readonly exited: ReturnType<typeof Promise.withResolvers<void>>
}
class MountTableChangedError extends Error {
  constructor(readonly original: Error) {
    super(original.message)
  }
}

/** Keep private kernel controls out of structural caller configurations. */
function publicKernelConfig(
  config: KernelWorkerInitConfig,
  mounts: KernelWorkerInitConfig["mounts"],
  ownerRuntimeId: number,
): KernelWorkerInitConfig {
  return {
    mounts,
    ownerRuntimeId,
    bootEpochNs: config.bootEpochNs,
    onBusy: config.onBusy,
    reloadGraceMs: config.reloadGraceMs,
    tmpfsBytes: config.tmpfsBytes,
    memoryBytes: config.memoryBytes,
  }
}

/** Delivery state for the owning filesystem, including a possibly delivered wrapper post. */
export let kernelInitSent: (client: VfsWorkerHostClient | undefined) => boolean

/**
 * Page-side async client for `VfsKernelWorker` (never blocks UI thread, owns no FS tree).
 */
export class VfsWorkerHostClient extends HostPathRequests {
  private readonly worker: Worker
  private readonly pending = new Map<number, PendingRequest>()
  private readonly watchListeners = new Map<number, (event: HostWatchNotification) => void>()
  private readonly lastFdClosedListeners = new Set<SocketDropListener>()
  private readonly lastRefDropListeners = new Set<SocketDropListener>()
  readonly servicePipes = new Map<string, () => void>()
  private readonly retainedFiles = new Map<number, (handle: number) => void>()
  private endpointServer: KernelEndpointServer | undefined
  private producerMemoryHandler: ProducerMemoryHandler | undefined
  private signalfdMaskHandler: SignalfdMaskHandler | undefined
  private socketEpollHandler: SocketEpollWatchHandler | undefined
  /** Each pipe's last event still being served (`inPipeOrder`). */
  private readonly pipeEvents = new Map<string, Promise<void>>()
  private readonly watchWakeListeners = new Set<(laneId: number) => void>()
  private readonly lazyPaths: LazyPathsHost
  /** Page proxies of kernel objects, mapped back to their kernel handle. */
  private readonly remotes = new RemoteObjectClient(
    (handle, method, args, transfer) =>
      this.call(
        {
          type: KernelRequestType.OBJECT_CALL,
          handle,
          method,
          args,
        },
        transfer,
      ) as Promise<RemoteValue>,
  )
  private nextId = 1
  private disposed = false
  /** The registry of port views, loading or loaded. */
  private views: Promise<PortViews> | undefined
  /** Set once port views end: every later one is refused. */
  private viewsEnded: { readonly superseded: boolean } | undefined
  private initSent = false
  static {
    kernelInitSent = (client) => client?.initSent ?? false
  }
  private admission?: Promise<void>
  private stopping = false
  private fatal: Error | undefined
  /** The Worker is lost: not even its shutdown can be asked for. */
  private lost = false
  /** Fenced by its owner: only the shutdown request still reaches a Worker that may be live. */
  private fenced = false
  private mountTable: readonly MountInfo[] = []
  /** A caller-owned Worker's exit lock this page watches, and the withdrawal of its wait. */
  private exitWatch: KernelExitWatch | undefined
  /** An owned Worker's lifetime anchors: its identification gates `init`, and they prove exit. */
  private lifetimeWatch: KernelLifetimeWatch | undefined
  /** Called once when the kernel Worker is lost; the client is already fenced by then. */
  onFatal: ((error: Error, reason?: OwnerLossReason) => void) | undefined
  /**
   * Observes the requests that wait on the kernel's answer: called with their count when one is
   * sent (`answered` false), and when the kernel answers any request or part, or every pending
   * request is rejected (`answered` true).
   */
  onKernelWait: ((awaiting: number, answered: boolean) => void) | undefined
  /** Finishes an incomplete `(active, draft)` OPFS catalog publication on the page's host. */
  onCompletePublication: ((workspace: string) => Promise<boolean>) | undefined
  /** Observes the stages the kernel reaches while mounting workspaces during `init`. */
  onStartupStage: ((event: HostStartupStageNotification) => void) | undefined

  /** The lock manager that proves an owned Worker's exit; none for a caller-owned Worker. */
  private readonly ownedLocks: LockManager | undefined

  private constructor(
    worker: Worker,
    private readonly ownsWorker: boolean,
    private readonly opfs: OpfsOwner,
    locks: LockManager | undefined,
  ) {
    super()
    this.worker = worker
    this.ownedLocks = ownsWorker ? (locks ?? (bunWorkers ? undefined : lifetimeLocks())) : undefined
    this.lazyPaths = new LazyPathsHost({
      register: (registrationId, prefixes) => {
        void this.call({
          type: KernelRequestType.REGISTER_LAZY_PATHS,
          registrationId,
          prefixes,
        }).catch(() => {})
      },
      markMaterialized: (registrationId, prefixes) => {
        void this.call({
          type: KernelRequestType.MARK_LAZY_PATHS_MATERIALIZED,
          registrationId,
          ...(prefixes !== undefined ? { prefixes } : {}),
        }).catch(() => {})
      },
      unregister: (registrationId) => {
        void this.call({
          type: KernelRequestType.UNREGISTER_LAZY_PATHS,
          registrationId,
        }).catch(() => {})
      },
      answer: (request, answer) => {
        void this.call({
          type: KernelRequestType.ANSWER_PAGE_REQUEST,
          request,
          answer,
        }).catch(() => {})
      },
    })
    this.worker.onmessage = (event: MessageEvent) => {
      const data = event.data as KernelWorkerResponse | KernelWorkerNotification
      if (typeof data === "object" && data !== null && "type" in data) {
        this.notify(data)
        return
      }
      const msg = data
      const entry = this.pending.get(msg.id)
      if (!entry) {
        if (msg.ok && isAcquiredLeaseResult(msg.result) && !this.disposed) {
          void this.releaseExecutableLease(msg.result.leaseId).catch(() => {})
        }
        return
      }
      if (msg.ok && msg.more) {
        this.onKernelWait?.(this.awaiting, true)
        entry.onPart?.(msg.result)
        return
      }
      this.pending.delete(msg.id)
      this.onKernelWait?.(this.awaiting, true)
      if (msg.ok) {
        entry.resolve(msg.result)
        return
      }
      const error = decodeWorkerError(msg)
      entry.reject(msg.mountTableChanged ? new MountTableChangedError(error) : error)
    }
    this.worker.onerror = (event: ErrorEvent) => {
      this.fail(new VfsOwnerLostError(event.message || "VFS Kernel Worker crashed"))
    }
    this.worker.onmessageerror = () => {
      this.fail(new VfsOwnerLostError("VFS Kernel Worker sent an unreadable message"))
    }
  }

  /** The terminal failure, once the kernel Worker or its storage worker is lost. */
  get failure(): Error | undefined {
    return this.fatal
  }

  /** Requests sent to the kernel that it has not answered yet. */
  get awaiting(): number {
    return this.pending.size
  }

  /** Whether a request made now reaches the kernel Worker, rather than being refused. */
  get accepting(): boolean {
    return !this.fatal && !this.disposed
  }

  /**
   * Terminal failure fence: reject every pending and every later request, end every watch,
   * and report the loss once. Idempotent.
   */
  fail(error: Error, reason?: OwnerLossReason): void {
    if (this.lost) return
    this.lost = true
    this.fenced = false
    this.endViews(reason === OwnerLossReason.Superseded || reason === OwnerLossReason.StorageLost)
    this.lifetimeWatch?.ready.reject(error)
    if (!this.ownsWorker) this.stopExitWatch()
    this.close(error)
    if (!this.ownsWorker)
      isolate(() => {
        void this.opfs.stop()?.catch(() => {})
      })
    this.onFatal?.(error, reason)
  }

  /**
   * The owner's fence after a refused startup: reject every pending and later request with
   * `error` and end every watch, but still admit the shutdown request, since the Worker may live
   * on. The exit watch stays armed until the owner stops the Worker or disposes it. No loss is
   * reported. Idempotent.
   */
  fence(error: Error): void {
    if (this.fatal) return
    this.fenced = true
    this.close(error)
  }

  private close(error: Error): void {
    this.fatal ??= error
    this.endViews(false)
    this.lazyPaths.close()
    this.mountTable = []
    this.rejectPending(error)
    const listeners = Array.from(this.watchListeners)
    this.watchListeners.clear()
    // A throwing watch callback must not skip the remaining watches or the caller's loss report.
    for (const [watchId, listener] of listeners) {
      isolate(() =>
        listener({ type: "watch-event", watchId, kind: WatchBatchKind.closed, events: [] }),
      )
    }
  }

  /**
   * The page asked the kernel Worker to stop, without a loss (a startup failure, or disposal):
   * clear any fence so nothing more reaches the dead Worker, reject every pending request, and
   * report nothing. A disposed client keeps its disposed error for later calls. Idempotent.
   */
  stopped(error: Error): void {
    this.fenced = false
    if (!this.fatal && !this.disposed) this.fatal = error
    if (this.pending.size > 0) this.rejectPending(this.fatal ?? error)
  }

  private notify(data: KernelWorkerNotification): void {
    if (data.type === OpfsLeaseEvent.GRANT) {
      void this.answerPage(data.request, () => this.opfs.grant(data.leaseId))
      return
    }
    if (data.type === OpfsLeaseEvent.REQUEST) {
      void this.answerPage(data.request, () => this.opfs.open())
      return
    }
    if (data.type === OpfsLeaseEvent.ACCEPT) return this.opfs.accept(data.leaseId)
    if (data.type === OpfsLeaseEvent.REJECT) return this.opfs.reject(data.leaseId)
    if (data.type === OpfsLeaseEvent.COMPLETE_PUBLICATION) {
      void this.answerPage(data.request, () => {
        if (!this.onCompletePublication) {
          throw new VfsErrnoError(Errno.EIO, "Catalog publication recovery is unavailable")
        }
        return this.onCompletePublication(data.workspace)
      })
      return
    }
    if (data.type === WorkerLifetimeType.REPORT) {
      this.identifyLifetime(data)
      return
    }
    if (data.type === STARTUP_STAGE_EVENT) {
      isolate(() => this.onStartupStage?.(data))
      return
    }
    if (data.type === "exit-lock") {
      this.armExitWatch(data.name, data.held)
      return
    }
    if (data.type === "owner-lost") {
      // An earlier client's exit lock on a shared Worker is not this page's loss.
      if (data.exitLock !== undefined && data.exitLock !== this.exitWatch?.name) return
      this.fail(new VfsOwnerLostError(data.message), data.reason)
      return
    }
    if (data.type === "last-fd-closed") {
      for (const listener of Array.from(this.lastFdClosedListeners)) {
        isolate(() => listener(data.drop, data.sequence))
      }
      return
    }
    if (data.type === "last-ref-drop") {
      for (const listener of Array.from(this.lastRefDropListeners)) {
        isolate(() => listener(data.drop, data.sequence))
      }
      return
    }
    if (isPipeRingEvent(data)) {
      this.pipeRingEvent(data)
      return
    }
    if (isCellEvent(data)) {
      this.cellEvent(data)
      return
    }
    if (isTerminalEvent(data)) {
      const server = this.endpointServer
      if (server) isolate(() => server.terminalReleased(data.endpointId, data.installer))
      return
    }
    if (isProducerMemoryEvent(data)) {
      handleProducerMemoryEvent(
        data,
        this.producerMemoryHandler,
        () => !this.disposed && !this.fatal,
        (request, value) =>
          this.call({
            type: KernelRequestType.ANSWER_PAGE_REQUEST,
            request,
            answer: { ok: true, value },
          }),
        isolate,
      )
      return
    }
    if (isSignalfdEvent(data)) {
      this.handleSignalfdEvent(data)
      return
    }
    if (isSocketEpollEvent(data)) {
      this.handleSocketEpollEvent(data)
      return
    }
    if (isLazyPathEvent(data)) {
      this.lazyPaths.handleEvent(data)
      return
    }
    if (data.type === "watch-wake") {
      for (const listener of Array.from(this.watchWakeListeners)) {
        isolate(() => listener(data.laneId))
      }
      return
    }
    const listener = this.watchListeners.get(data.watchId)
    if (data.kind === WatchBatchKind.closed) this.watchListeners.delete(data.watchId)
    if (listener) isolate(() => listener(data))
  }

  private handleSignalfdEvent(data: SignalfdEvent): void {
    if (data.type === SignalfdEventType.SET_MASK) {
      void this.answerPage(data.request, () =>
        this.signalfdMaskHandler
          ? this.signalfdMaskHandler.setMask(data.ofdId, data.mask).then(() => true)
          : Promise.resolve(true),
      )
      return
    }
    if (data.type === SignalfdEventType.WATCH_SIGNAL) {
      if (data.request !== undefined) {
        void this.answerPage(data.request, () =>
          this.signalfdMaskHandler?.watchSignal
            ? Promise.resolve(this.signalfdMaskHandler.watchSignal(data.pid, data.watching)).then(
                () => true,
              )
            : Promise.resolve(true),
        )
        return
      }
      if (this.signalfdMaskHandler?.watchSignal) {
        isolate(() => {
          void this.signalfdMaskHandler!.watchSignal!(data.pid, data.watching)
        })
      }
      return
    }
    if (data.type === SignalfdEventType.WATCH_TTY) {
      if (data.request !== undefined) {
        void this.answerPage(data.request, () =>
          this.signalfdMaskHandler?.watchTty
            ? Promise.resolve(this.signalfdMaskHandler.watchTty(data.watching)).then(() => true)
            : Promise.resolve(true),
        )
        return
      }
      if (this.signalfdMaskHandler?.watchTty) {
        isolate(() => {
          void this.signalfdMaskHandler!.watchTty!(data.watching)
        })
      }
      return
    }
    if (this.signalfdMaskHandler) {
      isolate(() => this.signalfdMaskHandler!.deleteMask(data.ofdId))
    }
  }

  private handleSocketEpollEvent(data: SocketEpollEvent): void {
    if (data.type === SocketEpollEventType.WATCH) {
      void this.answerPage(data.request, () => {
        const handler = this.socketEpollHandler
        if (!handler) {
          return Promise.reject(
            new VfsErrnoError(Errno.ENOTSUP, "Socket epoll bridge is unavailable"),
          )
        }
        return handler.watch(data.endpointId, data.slotIndex, data.needsSlab)
      })
      return
    }
    void this.answerPage(data.request, () => {
      const handler = this.socketEpollHandler
      if (!handler) {
        return Promise.reject(
          new VfsErrnoError(Errno.ENOTSUP, "Socket epoll bridge is unavailable"),
        )
      }
      handler.unwatch(data.endpointId, data.slotIndex)
      return Promise.resolve(true)
    })
  }

  /**
   * Caller-owned clients use a withdrawable loss notification. A browser facade owns the
   * Worker's backing and needs the stronger lifetime proof before it mints its first request.
   */
  private watchExit(mountsDisk: boolean): void {
    if (this.ownedLocks) return this.watchLifetime(this.ownedLocks, mountsDisk)
    const locks = lifetimeLocks()
    if (!locks) return
    const name = `waffle-vfs-kernel-exit-${crypto.randomUUID()}`
    this.exitWatch = { name, withdraw: new AbortController() }
    // Sent before `init`; the Worker answers with an `exit-lock` notification naming it.
    const hold: KernelExitLockMessage = { type: "holdExitLock", name, mountsDisk }
    this.worker.postMessage(hold)
  }

  /** Wait on the named lock, if it is this page's; a refusal (no Web Locks) leaves `onerror`. */
  private armExitWatch(name: string, held: boolean): void {
    const watch = this.exitWatch
    const locks = lifetimeLocks()
    if (!held || !locks || watch?.name !== name) return
    const exited = () => {
      if (this.exitWatch === watch) this.fail(new VfsOwnerLostError(KERNEL_EXITED))
    }
    void locks.request(name, { signal: watch.withdraw.signal }, exited).catch(() => {})
  }

  private watchLifetime(locks: LockManager, mountsDisk: boolean): void {
    const anchors = new LifetimeAnchors(locks, "waffle-vfs-kernel")
    const ready = Promise.withResolvers<void>()
    const exited = Promise.withResolvers<void>()
    void exited.promise.catch(() => {})
    this.lifetimeWatch = { anchors, ready, exited }
    try {
      this.worker.postMessage({
        type: WorkerLifetimeType.HOLD,
        arm: anchors.arm,
        mountsDisk,
      } satisfies HoldKernelLifetime)
    } catch (error) {
      anchors.release()
      throw error
    }
  }

  private identifyLifetime({ name, client }: WorkerLifetimeReply): void {
    const watch = this.lifetimeWatch
    if (watch?.anchors.arm.exit !== name) return
    if (!client) {
      watch.ready.reject(new Error("Kernel Worker could not hold its lifetime anchors"))
      return
    }
    watch.anchors.identify(client)
    watch.anchors.awaitExit(
      () => {
        watch.exited.resolve()
        if (!this.stopping) this.fail(new VfsOwnerLostError(KERNEL_EXITED))
      },
      () => {
        const error = new VfsOwnerLostError("Kernel Worker exit is unproven")
        watch.exited.reject(error)
        if (!this.stopping) this.fail(error)
      },
      false,
    )
    watch.ready.resolve()
  }

  /** Withdraw the page's wait, and let the Worker drop its lock (its owner may keep it running). */
  stopExitWatch(): void {
    const lifetime = this.lifetimeWatch
    if (lifetime) {
      this.lifetimeWatch = undefined
      lifetime.anchors.release()
      lifetime.ready.reject(disposedError())
    }
    const watch = this.exitWatch
    if (!watch) return
    watch.withdraw.abort()
    this.exitWatch = undefined
    const release: KernelExitLockMessage = { type: "releaseExitLock", name: watch.name }
    isolate(() => this.worker.postMessage(release))
  }

  /** Cancel a handshake that hasn't sent init or any backing to the owned kernel. */
  cancelUnsentStartup(): void {
    if (this.initSent || !this.lifetimeWatch) return
    this.fence(disposedError())
    this.stopExitWatch()
  }

  /**
   * The facade stopped admission. Browser backing stays owned until its lifetime ends. Throws
   * synchronously only when requesting the stop fails; a successful stop without a watch returns
   * a rejected exit-proof promise.
   */
  stopOwnedWorker(): void | Promise<void> {
    this.stopping = true
    let stopped: unknown
    try {
      stopped = this.worker.terminate()
    } catch (error) {
      this.stopping = false
      throw error
    }
    if (bunWorkers || !this.initSent) {
      this.stopExitWatch()
      return
    }
    const watch = this.lifetimeWatch
    if (!watch) return Promise.reject(new Error("Kernel Worker exit is unproven"))
    // Settles only on proof or once no proof can come; a caller bounds its own wait on it.
    watch.anchors.expectExit(stopped)
    return watch.exited.promise
  }

  /**
   * The kernel's requests and reports about the pipe rings it holds. A map can wait for the pipe's
   * notice, so each pipe's maps and releases are served in the order the kernel sent them: a
   * release never overtakes the map it ends.
   */
  private pipeRingEvent(data: PipeRingEvent): void {
    if (data.type === PipeRingEventType.REQUEST) {
      const { pipeId, installer, request } = data
      this.inPipeOrder(pipeId, () =>
        this.answerPage(request, () => this.endpointServer?.map(pipeId, installer)),
      )
      return
    }
    if (data.type === PipeRingEventType.RELEASE_END) {
      const { reservation, installer, request } = data
      // The page waits for the pipe's notice itself, and the kernel maps nothing to order it with.
      void this.answerPage(request, () => {
        if (!this.endpointServer) throw new VfsErrnoError(Errno.EIO, "No pipe server is available")
        return this.endpointServer.release(reservation, installer)
      })
      return
    }
    if (data.type === PipeRingEventType.CREATE) {
      void this.answerPage(data.request, () => this.endpointServer?.create(data.opener))
      return
    }
    const server = this.endpointServer
    if (data.type === PipeRingEventType.RELEASED) {
      const pipeId = data.pipeId
      const release = this.servicePipes.get(pipeId)
      if (release) return release()
      if (server)
        this.inPipeOrder(pipeId, () => isolate(() => server.unmap(pipeId, data.recipients)))
      return
    }
    if (server) isolate(() => server.fault(new Error(data.message), data.pid))
  }

  /** Run `step` once pipe `pipeId`'s earlier events are served. */
  private inPipeOrder(pipeId: string, step: () => void | Promise<void>): void {
    const earlier = this.pipeEvents.get(pipeId)
    const run = earlier ? earlier.then(step) : new Promise<void>((resolve) => resolve(step()))
    const served = run.catch(() => undefined)
    this.pipeEvents.set(pipeId, served)
    void served.then(() => {
      if (this.pipeEvents.get(pipeId) === served) this.pipeEvents.delete(pipeId)
    })
  }

  /**
   * The kernel's requests for the description cells it relays. A request waits for the lane's
   * post of the cell; a page that serves no pipes answers `undefined`.
   */
  private cellEvent(data: CellEvent): void {
    const server = this.endpointServer
    if (data.type === CellEventType.RELEASED) {
      if (server) isolate(() => server.cellReleased(data.cellId))
      return
    }
    void this.answerPage(data.request, () => server?.cell(data.cellId, data.installer))
  }

  /** A transfer stays revocable until the kernel acknowledges binding that exact lease. */
  private async answerPage(
    request: number,
    build: () => PageValue | Promise<PageValue>,
  ): Promise<void> {
    const post = (answer: PageAnswer) =>
      this.send(
        { type: KernelRequestType.ANSWER_PAGE_REQUEST, request, answer },
        answer.ok ? answer.transfer : undefined,
      )
    let offered: OpfsLease | undefined
    try {
      const value = await build()
      if (value === null || typeof value !== "object" || !("opfsPort" in value)) {
        await post({ ok: true, value })
        return
      }
      offered = value
      await post({ ok: true, value, transfer: [value.opfsPort, value.opfsControl] })
    } catch (error) {
      if (offered) this.opfs.reject(offered.leaseId)
      const message = error instanceof Error ? error.message : String(error)
      const errno = error instanceof VfsErrnoError ? error.errno : undefined
      const vfsError = error instanceof VfsError ? wireVfsError(error) : undefined
      isolate(() => {
        void post({ ok: false, error: { message, errno, vfsError } }).catch(() => {})
      })
    }
  }

  /**
   * Serve the pipes this page attached to the kernel: lanes then hand it the rings of the pipe
   * ends they install, and it maps a pipe through `server` while it relays or releases one.
   */
  serveKernelEndpoints(server: KernelEndpointServer): Promise<void> {
    this.endpointServer = server
    return this.send({ type: KernelRequestType.SERVE_KERNEL_ENDPOINTS }) as Promise<void>
  }

  private rejectPending(error: Error): void {
    const entries = Array.from(this.pending.values())
    this.pending.clear()
    this.onKernelWait?.(0, true)
    for (const entry of entries) (entry.abandon ?? entry.reject)(error)
  }

  /**
   * Start the kernel in `options.worker`. The caller created that Worker and terminates it; a
   * bundler only emits a Worker it can see as `new Worker(new URL(...))` where it is created.
   * A failed startup withdraws the exit watch, so the caller may keep the Worker and start it
   * again.
   */
  static create(
    config: KernelWorkerInitConfig,
    options: { readonly worker: Worker },
  ): StartedKernelClient {
    return VfsWorkerHostClient.start(config, options.worker, false, undefined)
  }

  /**
   * `create` for the filesystem facade, which owns the Worker's whole life: a failed startup keeps
   * the lifetime watch, since the kernel may still run. The facade needs its anchors to prove exit.
   * No `create` or `open` option reaches this. `locks` proves the Worker's exit; it defaults to
   * the page's Web Locks, which Bun Workers do without.
   */
  static createForOwner(
    config: OwnedKernelInit,
    worker: Worker,
    locks?: LockManager,
    owner?: OpfsOwner,
  ): StartedKernelClient {
    return VfsWorkerHostClient.start(config, worker, true, locks, owner)
  }

  private static start(
    config: KernelWorkerInitConfig | OwnedKernelInit,
    worker: Worker,
    retainExitWatch: boolean,
    locks: LockManager | undefined,
    owner?: OpfsOwner,
  ): StartedKernelClient {
    const opfs = owner ?? runtimeOpfsIoHost.owner()
    const client = new VfsWorkerHostClient(worker, retainExitWatch, opfs, locks)
    client.watchExit(mountsDisk(config))
    const transfer: MessagePort[] = []
    const init = async () => {
      // Option getters may throw. Reject ready while the unsent ports still belong to us.
      const mounts = owner ? config.mounts : opfs.prepare(config.mounts)
      client.admission = client.lifetimeWatch?.ready.promise
      for (const { opfs: lease } of mounts) {
        if (lease) transfer.push(lease.opfsPort, lease.opfsControl)
      }
      const input = retainExitWatch
        ? { ...config, mounts, ownerRuntimeId: opfs.id }
        : publicKernelConfig(config, mounts, opfs.id)
      if (client.admission) {
        await client.admission
        client.admission = undefined
      }
      if (!client.accepting || client.stopping) throw client.fatal ?? disposedError()
      client.initSent = true
      return client.callPaged<KernelWorkerInitResult & { mounts: MountInfo[] }>(
        { type: KernelRequestType.INIT, config: input },
        (init, page) => appendPage(init.mounts, page.mounts),
        transfer,
      )
    }
    const ready = init().then(
      (init) => {
        client.publishMountTable(init.mounts)
        return init.value
      },
      (err: unknown) => {
        if (!client.initSent) for (const port of transfer) port.close()
        // A failed startup is not a loss to report; the Worker's owner stops it.
        if (!retainExitWatch) {
          client.stopExitWatch()
          isolate(() => {
            void opfs.stop(client.initSent)?.catch(() => {})
          })
        }
        throw err
      },
    )
    return { client, ready }
  }

  static async open(
    config: KernelWorkerInitConfig,
    options: { readonly worker: Worker },
  ): Promise<VfsWorkerHostClient> {
    const { client, ready } = VfsWorkerHostClient.create(config, { worker: options.worker })
    await ready
    return client
  }

  async admitGuestLane(contextKey: ContextKey, caller?: CallerContext): Promise<AdmittedGuestLane> {
    if (!isContextKey(contextKey))
      throw new VfsErrnoError(Errno.EINVAL, "Invalid guest context key")
    const lane = (await this.call({
      type: KernelRequestType.ADMIT_LANE,
      contextKey,
      ...(caller ? { caller } : {}),
    })) as AdmittedGuestLane
    if (lane?.contextKey !== contextKey || lane.caller?.contextKey !== contextKey)
      throw new VfsErrnoError(Errno.EIO, "Unexpected guest lane context")
    return lane
  }

  attachGuestLane(
    laneId: number,
    contextKey: ContextKey,
    sab: SharedArrayBuffer,
    doorbellPort: MessagePort,
    caller?: CallerContext,
    generation?: number,
    slotTable?: SharedArrayBuffer,
    park?: SharedArrayBuffer,
    creator?: CreatorLane,
    rootPid?: number,
  ): Promise<void> {
    return this.call(
      {
        type: KernelRequestType.ATTACH_LANE,
        rootPid,
        ...(creator ? { creator } : {}),
        laneId,
        contextKey,
        sab,
        doorbellPort,
        ...(caller ? { caller } : {}),
        ...(generation !== undefined ? { generation } : {}),
        ...(slotTable ? { slotTable } : {}),
        ...(park ? { park } : {}),
      },
      [doorbellPort],
    ) as Promise<void>
  }

  detachGuestLane(laneId: number, options?: { readonly releasePin?: boolean }): Promise<void> {
    return this.call({
      type: KernelRequestType.DETACH_LANE,
      laneId,
      ...(options?.releasePin !== undefined ? { releasePin: options.releasePin } : {}),
    }) as Promise<void>
  }

  setTtyTable(contextKey: ContextKey, buffer: SharedArrayBuffer | null): Promise<void> {
    return this.call({
      type: KernelRequestType.SET_TTY_TABLE,
      contextKey,
      buffer,
    }) as Promise<void>
  }

  initProcessCwd(
    contextKey: ContextKey,
    cwd: string,
    caller?: CallerContext,
    image?: ImageRecord,
    task?: TaskBinding,
  ): Promise<number> {
    return this.call({
      type: KernelRequestType.INIT_PROCESS_CWD,
      contextKey,
      cwd,
      ...(caller ? { caller } : {}),
      ...(image ? { image } : {}),
      ...(task ? { task } : {}),
    }) as Promise<number>
  }

  commitProcessCwd(txId: number): Promise<void> {
    return this.call({ type: KernelRequestType.COMMIT_PROCESS_CWD, txId }) as Promise<void>
  }

  rollbackProcessCwd(txId: number): Promise<void> {
    return this.call({ type: KernelRequestType.ROLLBACK_PROCESS_CWD, txId }) as Promise<void>
  }

  retireContext(contextKey: ContextKey, successor: ContextKey): Promise<void> {
    return this.call({
      type: KernelRequestType.RETIRE_CONTEXT,
      contextKey,
      successor,
    }) as Promise<void>
  }

  setProducerMemoryHandler(handler: ProducerMemoryHandler): void {
    this.producerMemoryHandler = handler
  }

  exitProcess(
    contextKey: ContextKey,
    retiresChildContextKey?: ContextKey,
    options?: { readonly keepProducerMemory?: boolean },
  ): Promise<void> {
    return this.call({
      type: KernelRequestType.EXIT_PROCESS,
      contextKey,
      ...(retiresChildContextKey !== undefined ? { retiresChildContextKey } : {}),
      ...(options?.keepProducerMemory ? { keepProducerMemory: true } : {}),
    }) as Promise<void>
  }

  detachProducerMemory(contextKey: ContextKey): Promise<void> {
    return this.call({
      type: KernelRequestType.DETACH_PRODUCER_MEMORY,
      contextKey,
    }) as Promise<void>
  }

  openReadFileHandle(path: string): Promise<number> {
    return this.call({ type: KernelRequestType.OPEN_READ_FILE_HANDLE, path }) as Promise<number>
  }

  retainReadFileHandle(contextKey: ContextKey, fd: number): Promise<number> {
    return this.call({
      type: KernelRequestType.RETAIN_READ_FILE_HANDLE,
      contextKey,
      fd,
    }) as Promise<number>
  }

  async retainTransferFile(params: string, closed: (handle: number) => void) {
    const handle = await this.callKernel<number>({
      type: KernelRequestType.RETAIN_TRANSFER_FILE,
      params,
    })
    this.retainedFiles.set(handle, closed)
    return handle
  }

  closeReadFileHandle(handle: number): Promise<void> {
    // Closing through runtime.filesystem also returns the listener's quota.
    this.retainedFiles.get(handle)?.(handle)
    this.retainedFiles.delete(handle)
    return this.call({ type: KernelRequestType.CLOSE_READ_FILE_HANDLE, handle }) as Promise<void>
  }

  readRects(request: ReadRectsRequest): Promise<ArrayBuffer> {
    return this.call({ type: KernelRequestType.READ_RECTS, request }) as Promise<ArrayBuffer>
  }

  openReadRectsPort(): Promise<MessagePort> {
    return openReadRectsChannel((port) =>
      this.call({ type: KernelRequestType.OPEN_READ_RECTS_PORT, port }, [port]),
    )
  }

  reserveExec(
    sourceContextKey: ContextKey,
    childContextKey: ContextKey,
    selection: ExecSelection,
    image?: ImageRecord,
  ): Promise<readonly number[]> {
    return this.call({
      ...selection,
      type: KernelRequestType.RESERVE_EXEC,
      sourceContextKey,
      childContextKey,
      ...(image ? { image } : {}),
    }) as Promise<readonly number[]>
  }

  populateExec(contextKey: ContextKey, laneId: number): Promise<PopulatedExec> {
    return this.call({
      type: KernelRequestType.POPULATE_EXEC,
      contextKey,
      laneId,
    }) as Promise<PopulatedExec>
  }

  detachSleepContext(contextKey: ContextKey, laneId: number): Promise<bigint> {
    return this.callKernel({ type: KernelRequestType.DETACH_SLEEP_CONTEXT, contextKey, laneId })
  }

  attachWakeLane(req: WakeLaneRequest): Promise<{ readonly eventNotifySlot: number }> {
    return this.callKernel({ ...req, type: KernelRequestType.ATTACH_WAKE_LANE }, [req.doorbellPort])
  }

  rollbackWakeLane(key: WakeLaneKey): Promise<void> {
    return this.callKernel({ ...key, type: KernelRequestType.ROLLBACK_WAKE_LANE })
  }

  attachSpawnedLane(
    laneId: number,
    contextKey: ContextKey,
    sab: SharedArrayBuffer,
    doorbellPort: MessagePort,
    mode: "adopt" | "create",
    sourceContextKey: ContextKey,
    parentCaller: CallerContext,
    generation?: number,
    slotTable?: SharedArrayBuffer,
    retiresChildContextKey?: ContextKey,
    cwd?: string,
    park?: SharedArrayBuffer,
    image?: ImageRecord,
    task?: TaskBinding,
    rootPid?: number,
  ): Promise<SpawnedLaneReply> {
    return this.call(
      {
        type: KernelRequestType.ATTACH_SPAWNED_LANE,
        rootPid,
        laneId,
        contextKey,
        sab,
        doorbellPort,
        mode,
        sourceContextKey,
        ...(image ? { image } : {}),
        ...(task ? { task } : {}),
        parentCaller,
        ...(generation !== undefined ? { generation } : {}),
        ...(slotTable ? { slotTable } : {}),
        ...(retiresChildContextKey !== undefined ? { retiresChildContextKey } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(park ? { park } : {}),
      },
      [doorbellPort],
    ) as Promise<SpawnedLaneReply>
  }

  publishProcess(contextKey: ContextKey): Promise<void> {
    return this.call({ type: KernelRequestType.PUBLISH_PROCESS, contextKey }) as Promise<void>
  }

  setProcessDirectory(root: number, directory: SharedArrayBuffer | null): Promise<void> {
    return this.call({
      type: KernelRequestType.SET_PROCESS_DIRECTORY,
      root,
      directory,
    }) as Promise<void>
  }

  publishImage(contextKey: ContextKey, argv: readonly string[], exePath?: string): Promise<void> {
    return this.call({
      type: KernelRequestType.PUBLISH_IMAGE,
      contextKey,
      argv,
      ...(exePath === undefined ? {} : { exePath }),
    }) as Promise<void>
  }

  /** Admit the process owner's authority lane; its id tags the records it clones. */
  attachAuthorityLane(
    laneId: number,
    sab: SharedArrayBuffer,
    doorbellPort?: MessagePort,
  ): Promise<LaneAdmission> {
    const outcome = Promise.withResolvers<LaneAdmission>()
    const request = {
      type: KernelRequestType.ATTACH_AUTHORITY_LANE,
      laneId,
      sab,
      ...(doorbellPort ? { doorbellPort } : {}),
    }
    const transfer = doorbellPort ? [doorbellPort] : []
    const accepting = this.accepting
    this.call(request, transfer, undefined, () => outcome.resolve(LaneAdmission.lost)).then(
      () => outcome.resolve(LaneAdmission.admitted),
      () => {
        if (!accepting) doorbellPort?.close()
        outcome.resolve(LaneAdmission.refused)
      },
    )
    return outcome.promise
  }

  /** Subscribe to mixed-poll watch-wake notifications for guest lanes. */
  onWatchWake(listener: (laneId: number) => void): () => void {
    this.watchWakeListeners.add(listener)
    return () => {
      this.watchWakeListeners.delete(listener)
    }
  }

  /** Seal the authority lane, join its in-flight request and reap its pending records. */
  fenceSpawnLane(laneId: number): Promise<void> {
    return this.call({ type: KernelRequestType.FENCE_SPAWN_LANE, laneId }) as Promise<void>
  }

  async watch(
    path: string,
    recursive: boolean,
    listener: (event: HostWatchNotification) => void,
  ): Promise<{ readonly watchId: number; close(): Promise<void> }> {
    const watchId = (await this.call({
      type: KernelRequestType.WATCH_OPEN,
      path,
      recursive,
    })) as number
    this.watchListeners.set(watchId, listener)
    return {
      watchId,
      close: async () => {
        this.watchListeners.delete(watchId)
        await this.call({ type: KernelRequestType.WATCH_CLOSE, watchId })
      },
    }
  }

  onLastFdClosed(listener: SocketDropListener): () => void {
    this.lastFdClosedListeners.add(listener)
    return () => {
      this.lastFdClosedListeners.delete(listener)
    }
  }

  onLastRefDrop(listener: SocketDropListener): () => void {
    this.lastRefDropListeners.add(listener)
    return () => {
      this.lastRefDropListeners.delete(listener)
    }
  }

  /** Bind the page-side bridge committing and deleting `signalfd` masks in `ProcessOwner`. */
  setSignalfdMaskHandler(handler: SignalfdMaskHandler | undefined): void {
    this.signalfdMaskHandler = handler
  }

  /** Bind the page-side lazy `SocketEpollSlab` watch/unwatch bridge. */
  setSocketEpollHandler(handler: SocketEpollWatchHandler | undefined): void {
    this.socketEpollHandler = handler
  }

  /** Deliver a coalesced batch of socket-epoll readiness wakes to `waffle-fs`. */
  notifySocketEpollWake(entries: readonly SocketEpollWakeEntry[]): Promise<void> {
    return this.call({ type: KernelRequestType.SOCKET_EPOLL_WAKE, entries }) as Promise<void>
  }

  /** Deliver a `(pid, signal)` wake hint from `ProcessOwner` to `waffle-fs`. */
  notifyEpollSignal(root: number, pid: number, signal: number): Promise<void> {
    return this.call({
      type: KernelRequestType.NOTIFY_EPOLL_SIGNAL,
      root,
      pid,
      signal,
    }) as Promise<void>
  }

  /** Deliver a TTY transition wake hint from `ProcessOwner` to `waffle-fs`. */
  notifyEpollTty(root: number, slot: number): Promise<void> {
    return this.call({
      type: KernelRequestType.NOTIFY_EPOLL_TTY,
      root,
      slot,
    }) as Promise<void>
  }

  /** Send a typed kernel worker request and await its response. */
  callKernel<T>(
    body: DistributiveOmit<KernelWorkerRequest, "id">,
    transfer?: Transferable[],
  ): Promise<T> {
    return this.call(body, transfer) as Promise<T>
  }

  /** Let go of OPFS storage while processes stay in memory; answers whether it is parked. */
  parkStorage(): Promise<boolean> {
    return this.call({ type: KernelRequestType.PARK_STORAGE }) as Promise<boolean>
  }

  /** Take parked storage back, or cancel a park that has not detached yet. */
  reattachStorage(): Promise<void> {
    return this.call({ type: KernelRequestType.REATTACH_STORAGE }) as Promise<void>
  }

  /**
   * Read that every OPFS volume's storage is still its own, or reject. A lost one ends the runtime.
   */
  async checkStorage(): Promise<void> {
    await this.call({ type: KernelRequestType.CHECK_STORAGE })
  }

  sync(): Promise<readonly SyncResult[]> {
    return this.callPaged<SyncResult[]>({ type: KernelRequestType.SYNC }, appendPage)
  }

  servePending(handler: PendingHandler): { dispose(): void } {
    return this.lazyPaths.servePending(handler)
  }

  registerLazyPaths(spec: LazyPathSpec, materialize: LazyPathMaterializer): LazyPathRegistration {
    return this.lazyPaths.register(spec, materialize)
  }

  /**
   * Ask the kernel to end every parked wait: workspace and file lock waits and watch reads. A
   * kernel that cannot be asked would hold them for good, so a failed send fails it as lost and
   * throws that loss.
   */
  endParkedWaits(): Promise<void> {
    this.lazyPaths.endParkedWaits()
    try {
      return this.send({ type: KernelRequestType.END_PARKED_WAITS }) as Promise<void>
    } catch {
      const lost = new VfsOwnerLostError(
        "VFS Kernel Worker could not be asked to end its parked waits, so the page stops it; " +
          "writes it had not synced may be lost",
      )
      this.fail(lost)
      throw lost
    }
  }

  /** Kernel barrier: resolves once every admitted host and guest request has settled. */
  drain(): Promise<void> {
    return this.call({ type: KernelRequestType.DRAIN }) as Promise<void>
  }

  async root(path: BytePath, options?: RootOptions): Promise<RootedFilesystem> {
    const value = (await this.call({
      type: KernelRequestType.ROOT_OPEN,
      path,
      ...(options ? { options } : {}),
    })) as RemoteValue
    return this.remotes.revive(value) as RootedFilesystem
  }

  reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult> {
    return this.call({
      type: KernelRequestType.RECONCILE,
      volume,
      operation,
    }) as Promise<ReconcileResult>
  }

  /** Page access to the current kernel owner's mount table. */
  readonly mounts: MountManager = {
    list: () => {
      if (this.fatal) throw this.fatal
      return this.mountTable
    },
    mount: (spec: MountSpec) => this.mountCall({ type: KernelRequestType.MOUNT_ADD, spec }),
    bind: (source, at, options) =>
      this.mountCall({
        type: KernelRequestType.MOUNT_BIND,
        source: this.remotes.handleOf(source),
        at,
        readOnly: options.readOnly,
      }),
    unmount: async (mountId, options) => {
      await this.mountCall({
        type: KernelRequestType.MOUNT_REMOVE,
        mountId,
        ...(options?.detach !== undefined ? { detach: options.detach } : {}),
      })
    },
  }

  /**
   * Issue a RuntimeView port synchronously. The kernel answers once, for the filesystem grant:
   * a port bound directly to the granted root, or a refusal. The page's view registry then
   * serves the view on the returned port: its filesystem port, its terminals and its surfaces,
   * or the refusal `connectRuntimeView` rejects with. A request that fails unanswered is refused.
   */
  createViewPort(grants: RuntimeViewGrants): MessagePort {
    const root = grants.filesystem ? this.remotes.handleOf(grants.filesystem.root) : undefined
    const view = new MessageChannelConstructor()
    const kernel = new MessageChannelConstructor()
    const answer = Promise.withResolvers<ViewExtras>()
    kernel.port2.onmessage = (event: MessageEvent<ViewPortReply>) => {
      kernel.port2.onmessage = null
      const reply = event.data
      if (reply.kind === ViewPortMessageKind.Opened && reply.fsPort) {
        // The kernel's filesystem view lives until the page view ends and says so here.
        answer.resolve({ fsPort: reply.fsPort, release: () => revokeViewPort(kernel.port2) })
        return
      }
      kernel.port2.close()
      if (reply.kind === ViewPortMessageKind.Refused) answer.reject(new Error(reply.message))
      else answer.resolve({})
    }
    void this.call(
      {
        type: KernelRequestType.VIEW_PORT,
        port: kernel.port1,
        writable: grants.filesystem?.writable ?? false,
        ...(root !== undefined ? { root } : {}),
      },
      [kernel.port1],
    ).catch((error: unknown) => {
      // A lost success reply still means the worker answered on the view channel; a lost
      // refusal reply means it never did.
      if (error instanceof ReplySendError && error.succeeded) return
      kernel.port2.close()
      answer.reject(error)
    })
    const surfaces = Array.from(grants.surfaces ?? [], (surface) => ({ id: surface.id }))
    const extras = answer.promise.then((granted) => ({ surfaces, ...granted }))
    // A refusal can come before the registry has loaded to hear it; the registry still does.
    extras.catch(() => {})
    this.viewRegistry().then(
      (views) => views.servePort(view.port1, grants, extras),
      // A page that cannot load the registry serves no view: give back what the kernel granted.
      () => {
        view.port1.close()
        void extras.then(releaseViewExtras, () => {})
      },
    )
    return view.port2
  }

  /** The registry of this runtime's port views, loaded with the first one. */
  private viewRegistry(): Promise<PortViews> {
    this.views ??= import("../ownership/view-registry.js").then(
      ({ PortViews }) => {
        const views = new PortViews()
        if (this.viewsEnded) views.end(this.viewsEnded.superseded)
        return views
      },
      (error: unknown) => {
        this.views = undefined
        throw error
      },
    )
    return this.views
  }

  /** End every port view, and refuse every later one: the runtime ended or was superseded. */
  private endViews(superseded: boolean): void {
    this.viewsEnded ??= { superseded }
    const { viewsEnded } = this
    this.views?.then(
      (views) => views.end(viewsEnded.superseded),
      () => {},
    )
  }

  /**
   * Dispose the kernel. Its barrier or disk-close failure rejects after the Worker stops. Every
   * later call, including one through a retained proxy, rejects instead of waiting on it.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.endViews(false)
    const disposing = this.initSent ? this.call({ type: KernelRequestType.DISPOSE }) : undefined
    this.disposed = true
    try {
      if (disposing) await (this.ownsWorker ? disposing : this.opfs.join(disposing))
    } finally {
      this.rejectPending(disposedError())
      if (!this.ownsWorker) {
        this.stopExitWatch()
        await this.opfs.stop()
      }
    }
  }

  private mountCall(
    body: Exclude<MountMutation, { type: typeof KernelRequestType.MOUNT_REMOVE }>,
  ): Promise<MountInfo>
  private mountCall(
    body: Extract<MountMutation, { type: typeof KernelRequestType.MOUNT_REMOVE }>,
  ): Promise<void>
  private async mountCall(body: MountMutation): Promise<MountInfo | void> {
    const mounts = await this.callPaged<MountInfo[]>(body, appendPage).catch(
      async (error: unknown) => {
        if (error instanceof MountTableChangedError || error instanceof ReplySendError) {
          await this.refreshMountTable()
        }
        throw error instanceof MountTableChangedError ? error.original : error
      },
    )
    const value = body.type === KernelRequestType.MOUNT_REMOVE ? undefined : mounts.shift()
    this.publishMountTable(mounts)
    return value
  }

  private publishMountTable(mounts: readonly MountInfo[]): void {
    if (this.fatal) throw this.fatal
    if (!this.disposed) this.mountTable = mounts
  }

  private async refreshMountTable(): Promise<void> {
    try {
      const mounts = await this.callPaged<MountInfo[]>(
        { type: KernelRequestType.MOUNT_LIST },
        appendPage,
      )
      this.publishMountTable(mounts)
    } catch {
      if (this.fatal || this.disposed) return
      isolate(() =>
        this.fail(new VfsOwnerLostError("Could not reconcile the filesystem worker mount table")),
      )
    }
  }

  protected async callPaged<T>(
    body: DistributiveOmit<KernelWorkerRequest, "id">,
    append: (result: T, page: T) => void,
    transfer: Transferable[] = [],
  ): Promise<T> {
    let result: T | undefined
    const last = (await this.call(body, transfer, (value) => {
      const page = value as T
      if (result !== undefined) {
        append(result, page)
        return
      }
      result = page
    })) as T
    if (result === undefined) return last
    append(result, last)
    return result
  }

  protected callAbortable(
    body: DistributiveOmit<KernelWorkerRequest, "id">,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!signal) return this.call(body)
    if (signal.aborted) return Promise.resolve(undefined)
    if (this.admission) {
      return this.admission.then(() => this.callAbortable(body, signal))
    }
    if (this.fatal) return Promise.reject(this.fatal)
    if (this.disposed) return Promise.reject(disposedError())
    const requestId = this.nextId
    const pending = this.call(body)
    const onAbort = () => {
      void this.call({
        type: KernelRequestType.CANCEL_EXECUTABLE_REQUEST,
        requestId,
      }).catch(() => {})
    }
    signal.addEventListener("abort", onAbort, { once: true })
    return pending.finally(() => signal.removeEventListener("abort", onAbort))
  }

  protected call(
    body: DistributiveOmit<KernelWorkerRequest, "id">,
    transfer: Transferable[] = [],
    onPart?: PendingRequest["onPart"],
    abandon?: PendingRequest["abandon"],
  ): Promise<unknown> {
    try {
      return this.send(body, transfer, onPart, abandon)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /** Post `body`; a send that throws leaves nothing pending and throws to the caller. */
  private send(
    body: DistributiveOmit<KernelWorkerRequest, "id">,
    transfer: Transferable[] = [],
    onPart?: PendingRequest["onPart"],
    abandon?: PendingRequest["abandon"],
  ): Promise<unknown> {
    if (this.fatal && !(this.fenced && body.type === KernelRequestType.DISPOSE))
      return Promise.reject(this.fatal)
    if (this.disposed) return Promise.reject(disposedError())
    // The init reaction was registered first. Send it before calls that arrive during the handshake.
    if (this.admission) return this.admission.then(() => this.call(body, transfer, onPart, abandon))
    const id = this.nextId++
    const reply = new Promise((resolve, reject) => {
      this.pending.set(
        id,
        abandon ? { resolve, reject, onPart, abandon } : { resolve, reject, onPart },
      )
    })
    let send: Worker["postMessage"] | undefined
    try {
      send = this.worker.postMessage
      Reflect.apply(send, this.worker, [{ ...body, id }, transfer])
    } catch (error) {
      this.pending.delete(id)
      if (!send || postSendsOrThrows(send)) {
        if (body.type === KernelRequestType.INIT) this.initSent = false
        throw error
      }
      if (error !== null && (typeof error === "object" || typeof error === "function")) {
        ambiguousWorkerSends.add(error)
        throw error
      }
      throw new AmbiguousWorkerSendError(error)
    }
    this.onKernelWait?.(this.awaiting, false)
    return reply
  }
}

interface StartedKernelClient {
  readonly client: VfsWorkerHostClient
  readonly ready: Promise<KernelWorkerInitResult["value"]>
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never

/** Error thrown by a non-native Worker wrapper whose send outcome is unknown. */
class AmbiguousWorkerSendError extends Error {
  override readonly name = "AmbiguousWorkerSendError"
  constructor(cause: unknown) {
    super(`VFS worker send outcome is ambiguous: ${String(cause)}`, { cause })
  }
}

const ambiguousWorkerSends = new WeakSet<object>()

/** True when a Worker send threw through a non-native wrapper and may still have delivered. */
export function isAmbiguousWorkerSend(error: unknown): boolean {
  if (error instanceof AmbiguousWorkerSendError) return true
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    return ambiguousWorkerSends.has(error)
  }
  return false
}

/** Give back what a view was granted but never served. */
function releaseViewExtras({ fsPort, release }: ViewExtras): void {
  fsPort?.close()
  release?.()
}

/** Tell the kernel a view ended, so the filesystem view it opened for that view ends too. */
function revokeViewPort(port: MessagePort): void {
  port.postMessage({ kind: ViewPortMessageKind.Revoke } satisfies ViewPortRevoke)
  port.close()
}

function disposedError(): VfsErrnoError {
  return new VfsErrnoError(Errno.EBADF, "VFS Kernel Worker is disposed")
}

/** Page-side handler syncing `signalfd` masks and epoll watch hints from `VfsKernelWorker` to `ProcessOwner`. */
export interface SignalfdMaskHandler {
  setMask(ofdId: bigint, mask: bigint): Promise<void>
  deleteMask(ofdId: bigint): void
  watchSignal?(pid: number, watching: boolean): Promise<void> | void
  watchTty?(watching: boolean): Promise<void> | void
}

/** Page-side handler serving lazy 96 KiB `SocketEpollSlab` watches from `VfsKernelWorker`. */
export interface SocketEpollWatchHandler {
  watch(endpointId: number, slotIndex: number, needsSlab: boolean): Promise<SocketEpollWatchResult>
  unwatch(endpointId: number, slotIndex: number): void
}

/** What the page serves the kernel for the endpoints it relays: pipe rings and description cells. */
export interface KernelEndpointServer {
  rootOf?(contextKey: ContextKey): number | undefined
  /**
   * Pipe `pipeId`'s shared state, once a lane of fs context `installer`, which installed an end of
   * it, attached it; held for the kernel until `unmap`. `undefined` once nothing will serve it.
   */
  map(pipeId: string, installer: number): Promise<ServedPipe | undefined>
  /**
   * A new FIFO pipe for an opener in fs context `opener`, held for the kernel until `unmap`, under
   * the kernel FIFO holder row of that context's root; `undefined` when the root is not adopted.
   */
  create(opener: number): PipeSharedHandle | undefined
  /**
   * Release the reference `reservation` names, which a lane of fs context `installer` installed,
   * once its pipe was attached; `undefined` once nothing will serve the pipe.
   */
  release(reservation: PipeReservation, installer: number): Promise<true | undefined>
  /** The kernel no longer maps pipe `pipeId`. */
  unmap(pipeId: string, recipients?: readonly KernelPipeRecipient[]): void
  /**
   * The kernel could not release a ring reference it held, for process `pid` unless it was the
   * kernel's own. The reference leaked, unless it ended with that process.
   */
  fault(error: Error, pid?: number): void
  /**
   * Description cell `cellId`, once a lane of fs context `installer` posted it;
   * `undefined` once nothing will. The page keeps the cell for the kernel until `cellReleased`.
   */
  cell(cellId: string, installer: number): Promise<SharedArrayBuffer | undefined>
  /** Creator-minted pipe allocation id for a live `PIPE_FLAGS` cell, if any. */
  cellAllocationId?(cellId: string): string | undefined
  /** The description that installed `cellId` is gone. */
  cellReleased(cellId: string): void
  /**
   * The process's last slot of terminal endpoint `endpointId` closed in a lane that did not release
   * its hold: the process owner releases the hold it keeps for the epoch of fs context `installer`,
   * once, and only while that epoch lives.
   */
  terminalReleased(endpointId: number, installer: number): void
}

/** Run a page callback whose throw must not interrupt the caller's cleanup. */
function isolate(callback: () => void): void {
  try {
    callback()
  } catch {
    // The callback's owner reports its own failures; cleanup continues.
  }
}

/** Whether `init` will mount a disk. An option that throws makes `init` fail, which reads it too. */
function mountsDisk(config: KernelWorkerInitConfig): boolean {
  try {
    return config.mounts.some(({ type }) => type === DriverKind.DISKFS)
  } catch {
    return false
  }
}

function isAcquiredLeaseResult(value: unknown): value is { readonly leaseId: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    "leaseId" in value &&
    typeof (value as { readonly leaseId: unknown }).leaseId === "number"
  )
}
