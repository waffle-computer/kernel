import type { ContextKey } from "../../vfs/types.js"
import { ENOSYS } from "../../core/control/errno.js"
import { describeFailures } from "../../core/control/error-causes.js"
import type { Reservation, ContinuationPage, OwnerContinuations } from "./continuation/attempt.js"
import {
  reportWorkerLifetime,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import { bindRootContext, imageUsage, publishControllingTty } from "./procfs.js"
import { controlLoad } from "../control.js"
import {
  directoryReaperPid,
  directoryState,
  isCollectedProcess,
  isSyntheticRootRow,
  wakeDirectory,
} from "../directory.js"
import { epochAdmits, MAIN_THREAD_ID, THREAD_ID_LIMIT } from "../directory/arbiter.js"
import { ProcessIdentityAllocator } from "../identity.js"
import { admitsMainImage, execHoldsMember, execSeal, execCommit } from "./exec.js"
import { readOutcome, selectOutcome, type OutcomeWord } from "../outcome.js"
import { attachPipePublicationRegistry } from "../pipes.js"
import { wakeParkWord } from "../signals.js"
import { spawnError } from "../start-failure.js"
import { HOST_TTY_IMAGE_KEY, type TtyCaller } from "../tty/caller.js"
import { TtyController, type TtyParkContext } from "../tty/controller.js"
import { allocateTtyTable } from "../tty/table.js"
import { ProcessErrno, ProcessError, ProcessExitKind, Signal } from "../types.js"
import {
  deliverTtyGroupSignal,
  deliverTtySessionLeaderSignal,
  hasLiveSessionGroup,
  reconcileOwnerGroupLifecycles,
  serveGuestKillGroup,
  serveGuestSetpgid,
  serveGuestSetsid,
  type GroupChangeOutcome,
} from "./groups.js"
import {
  assertBootAdmissionOpen,
  BootOutcomeKind,
  BootState,
  isBootAdmissionOpen,
  transitionBootOnForceStop,
  transitionBootOnInitExit,
  transitionBootOnReboot,
  type BootTransitionResult,
} from "../directory/boot-state.js"
import { LaneKernel, type KernelLaneStep } from "./kernel-lane.js"
import { OwnerDoorbell } from "./doorbell.js"
import { OwnerControlType, OwnerPageType, RestoreStep } from "./message-types.js"
import type {
  MainRegistration,
  ServiceControlMessage,
  ServicePageMessage,
} from "./service-messages.js"
import { WakeTick } from "./wake.js"
import { OwnerLaneView, type OwnerRequestCopy } from "./lane.js"
import {
  decodeOwnerRequestFrame,
  OwnerRequestKind,
  type OwnerRequestBody,
} from "./request-codec.js"
import { OwnerPipeDirectory } from "./pipe-directory.js"
import { NamedPipeFence, OwnerFaulted, namedPipeIds } from "./pipe-fence.js"
import {
  addImagePark,
  adoptImageTtyTransfers,
  checkSignalCaller,
  clearImagePark,
  encodeSignalMaskReply,
  serveClaimSignalfd,
  serveGuestKillJob,
  serveGuestKillPid,
  servePageSignalJob,
  servePageSignalPid,
  servePageSignalTargets,
  buildPageSignalReply,
  OwnerEpollWatches,
  SignalfdMaskStore,
  type GuestSignalOutcome,
} from "./signals.js"
import {
  bodyNeedsAttachment,
  ForkContextFence,
  retireForkReservation,
  serveForkCancel,
  serveForkExec,
  serveForkExit,
  serveForkReserve,
  type ForkFenceControlMessage,
  type ForkFencePageMessage,
  type ForkResumeTarget,
  type OwnerForkHost,
} from "./fork.js"
import {
  buildOwnerTtyCaller,
  isTtyCallerSignalIgnoredOrBlocked,
  isTtyCallerSignalPending,
  serveGuestTtyRequest,
} from "./tty/guest.js"
import {
  ContinuationKind,
  serveSpawn,
  type OwnerImage,
  type OwnerLaunchPayload,
  type OwnerRequestSource,
  type OwnerRoot,
  type OwnerSpawnStep,
} from "./spawn.js"
import {
  addLogicalMember,
  createLogicalStopStore,
  createTtyParkContext,
  isLogicalProcessStopped,
  isOrphanedProcessGroupLive,
  reconcilePendingLogicalStops,
  removeLogicalMember,
  serveGuestDefaultStop,
  serveGuestSignalDisposition,
  serveGuestSignalMask,
  wakeRootTtyWaiters,
} from "./stop.js"
import { OwnerHostTtyBridge } from "./tty/host.js"
import {
  createSpawnStartReceiptStore,
  readSpawnStartReceipt,
  releaseSpawnStartReceipt,
  serveChildConfirmed,
} from "./sigchld.js"
import { createOwnerTimerStore, serveTimerOwnerRequest } from "./timers.js"
import {
  hasThreadSignals,
  serveThreadKill,
  serveThreadSignalClaim,
  serveThreadSignalMask,
  serveThreadSignalPending,
} from "./thread-kill.ts"
import { hasThreadSignal } from "./thread-signals.ts"
import type { OwnerThreadSpawns } from "./thread-spawns.ts"
import { OwnerThreads, refuseStartPermit } from "./threads.js"

export type { ForkResumeTarget }
export type { PipeNoticeDisposition } from "./service-messages.js"

/** A Worker can select proc_exit after admission was checked. Signal delivery publishes
 * the winner, so only enter it if SIGKILL is the selected outcome. */
export function selectContinuationKill(word: OutcomeWord): boolean {
  const winner = selectOutcome(word, { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL })
  return winner?.kind === ProcessExitKind.SIGNALED && winner.code === Signal.SIGKILL
}

/**
 * What a thread image shares with its main image: the process, its credentials and the epoch's
 * TTY holder. The main image's VFS lane id stays with it (fork enters the child through the
 * caller's own lane), as does its per-image fork state.
 */
function threadImageBase(
  main: OwnerImage,
): Omit<OwnerImage, "key" | "lane" | "park" | "retired" | "vfsLaneId"> {
  return {
    root: main.root,
    handle: main.handle,
    generation: main.generation,
    contextKey: main.contextKey,
    holder: main.holder,
    ...(main.continuation === ContinuationKind.THREADED ? { continuation: main.continuation } : {}),
    caller: main.caller,
    ...(main.cgroup === undefined ? {} : { cgroup: main.cgroup }),
    ...(main.hostPrograms === undefined ? {} : { hostPrograms: main.hostPrograms }),
    ...(main.commandTransfer ? { commandTransfer: main.commandTransfer } : {}),
  }
}

/** Backstop for a lost WebKit wake on the owner's doorbell and kernel reply waits. */
const OWNER_RECHECK_MS = 250
const WASI_EIO = 29
const EMPTY_TTY_REPLY = new Uint8Array(0)

/** The owner channel also carries lifetime and fork-fence messages. */
export type OwnerControlMessage =
  | HoldWorkerLifetime
  | ForkFenceControlMessage
  | ServiceControlMessage
export type OwnerPageMessage = WorkerLifetimeReply | ForkFencePageMessage | ServicePageMessage

export interface OwnerPage {
  readonly continuation?: ContinuationPage
  readonly restoreTransport?: true
  postMessage(message: OwnerPageMessage): void
  /** Optional host error sink when a fault notice cannot be posted; defaults to uncaught microtask throw. */
  reportError?(error: unknown): void
}

/**
 * The process owner's realm-independent state: adopted roots, registered images and the
 * kernel's authority lane. Each message is one turn; a spawn yields only around its kernel call.
 * A launch that cannot be posted to the page is a fault: the owner reports it and serves
 * nothing more, and the page terminates it.
 */
export class ProcessOwnerService {
  private readonly roots = new Map<number, OwnerRoot>()
  private readonly images = new Map<number, OwnerImage>()
  /** Accepted spawn turns by image key. */
  private readonly inflight = new Map<number, Set<Promise<unknown>>>()
  /** Released roots whose receipt waits until the final image finishes retirement. */
  private readonly releasedRoots = new Set<number>()
  /** Pipe notices the page dispatched, per registered image; deleted with its retirement. */
  private readonly received = new Map<number, number>()
  /** Pending page host-revocation acknowledgements for fatal guest signal notices. */
  private readonly signalAcks = new Map<
    number,
    { readonly root: number; resolve(result: number): void }
  >()
  private readonly forkFence: ForkContextFence
  private readonly hostTty: OwnerHostTtyBridge
  private readonly signalfdMasks = new SignalfdMaskStore()
  private nextSignalAck = 1
  private nextTtyTransferId = 1
  private readonly fence: NamedPipeFence
  private kernel?: LaneKernel
  private doorbell?: OwnerDoorbell
  /** One backstop tick for the owner's doorbell and kernel reply waits (`null` disables it for tests). */
  private readonly tick: WakeTick | null
  /** The stop can arrive before the lane when the kernel was already stopped at its opening. */
  private kernelStopped = false
  private faulted = false
  private threadSpawns?: OwnerThreadSpawns
  private continuations?: OwnerContinuations
  private restoreTransport?: import("./continuation/transport.js").RestoreTransport
  private readonly epollWatches: OwnerEpollWatches

  constructor(
    private readonly page: OwnerPage,
    private readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void,
    private readonly kernelBarrier?: (step: KernelLaneStep) => Promise<void> | void,
    fenceRecheckMs?: number,
    tickMs: number | null = OWNER_RECHECK_MS,
  ) {
    this.tick = tickMs === null ? null : new WakeTick(tickMs)
    this.epollWatches = new OwnerEpollWatches(
      (root, pid, signal, ack) =>
        this.postPageMessage({
          type: OwnerPageType.EPOLL_SIGNAL_WAKE,
          root,
          pid,
          signal,
          ...(ack === undefined ? {} : { ack }),
        }),
      (root, slot) => this.postPageMessage({ type: OwnerPageType.EPOLL_TTY_WAKE, root, slot }),
      () => this.faulted,
    )
    this.fence = new NamedPipeFence({
      received: (key) => this.received.get(key),
      faulted: () => this.faulted,
      ...(fenceRecheckMs === undefined ? {} : { recheckMs: fenceRecheckMs }),
    })
    this.forkFence = new ForkContextFence(
      (message) => this.postPageMessage(message),
      () => this.faulted,
      () => new OwnerFaulted(),
    )
    this.hostTty = new OwnerHostTtyBridge((key) => this.roots.get(key), {
      postMessage: (message) => {
        this.postPageMessage(message)
      },
    })
  }

  /** The realm is ending (a test's in-process owner): stop scanning lanes. */
  stop(): void {
    this.cancelPendingWork()
    this.continuations?.dispose()
    this.doorbell?.stop()
    this.doorbell = undefined
    this.tick?.stop()
    this.releaseAllSignalAcks()
    this.forkFence.releaseAll()
    for (const root of this.roots.values()) root.timers?.dispose()
  }

  handle(message: OwnerControlMessage): void {
    if (this.faulted) return
    switch (message.type) {
      case WorkerLifetimeType.HOLD:
        // A reply the page cannot receive faults the owner, as every other failed page post does.
        reportWorkerLifetime(message, (reply) => this.page.postMessage(reply)).catch(
          (error: unknown) => this.faultOwner(error),
        )
        return
      case OwnerControlType.DOORBELL:
        this.doorbell ??= new OwnerDoorbell(
          message.doorbell,
          (key, request) => this.serve(key, request),
          this.tick,
          undefined,
          () => this.onDoorbellWake(),
        )
        return
      case OwnerControlType.KERNEL:
        this.kernel = new LaneKernel(
          message.lane,
          message.epoch,
          this.kernelBarrier,
          this.tick,
          message.port,
        )
        if (this.kernelStopped) this.releaseKernel(this.kernel)
        return
      case OwnerControlType.VFS_OWNER_LOST:
        this.kernel?.notifyOwnerLost()
        for (const root of this.roots.values()) root.threads?.cancelCopies()
        this.continuations?.kernelLost()
        return
      case OwnerControlType.KERNEL_STOPPED:
        this.kernelStopped = true
        for (const root of this.roots.values()) root.threads?.cancelCopies()
        this.continuations?.kernelLost()
        if (this.kernel) this.releaseKernel(this.kernel)
        return
      case OwnerControlType.ROOT: {
        const ttyTable = message.ttyTable ?? allocateTtyTable()
        const ttys = new TtyController(ttyTable, {
          signalGroup: (sessionId, pgid, signal, caller) => {
            const root = this.roots.get(message.key)
            if (!root) return undefined
            const outcome = deliverTtyGroupSignal(root, sessionId, pgid, signal, caller)
            if (outcome.pids.length > 0) this.postSignalNotice(root.key, outcome)
            return {
              callerStopped: outcome.callerStopped,
              callerHandled: outcome.callerHandled,
            }
          },
          signalSessionLeader: (sessionId, signal) => {
            const root = this.roots.get(message.key)
            if (!root) return
            const outcome = deliverTtySessionLeaderSignal(root, sessionId, signal)
            if (outcome.pids.length > 0) this.postSignalNotice(root.key, outcome)
          },
          hasLiveGroupInSession: (sessionId, pgid) =>
            hasLiveSessionGroup(message.directory, sessionId, pgid),
          isSigttinIgnoredOrBlocked: (caller) =>
            caller.forkChild
              ? caller.forkChildSigttinSuppressed === true
              : isTtyCallerSignalIgnoredOrBlocked(caller, Signal.SIGTTIN, (key) =>
                  this.resolveLiveImageRow(key),
                ),
          isSigttouIgnoredOrBlocked: (caller) =>
            caller.forkChild
              ? caller.forkChildSigttouSuppressed === true
              : isTtyCallerSignalIgnoredOrBlocked(caller, Signal.SIGTTOU, (key) =>
                  this.resolveLiveImageRow(key),
                ),
          isOrphanedProcessGroup: (sessionId, pgid) =>
            isOrphanedProcessGroupLive(message.directory, sessionId, pgid),
          isCallerStopped: (caller) => {
            const root = this.roots.get(message.key)
            return root ? isLogicalProcessStopped(root, caller.logicalPid) : false
          },
          isCallerInterrupted: (caller) =>
            isTtyCallerSignalPending(caller, (key) => this.resolveLiveImageRow(key)) ||
            hasThreadSignal(this.images.get(caller.imageKey)?.threadSignals),
          allocateTransferId: () => this.nextTtyTransferId++,
          resolveCaller: (imageKey) => this.resolveLiveTtyCaller(imageKey),
          onSlotNotify: (slot) => {
            wakeRootTtyWaiters(this.roots.get(message.key))
            this.epollWatches.notifyTty(message.key, slot)
          },
          onControllingTty: (pid, slot) => publishControllingTty(message.directory, pid, slot),
        })
        const root: OwnerRoot = {
          key: message.key,
          directory: message.directory,
          identity: message.identity,
          identities: new ProcessIdentityAllocator(message.identity),
          pipes: attachPipePublicationRegistry(message.pipeRegistry),
          pipeRegistry: message.pipeRegistry,
          pipeDirectory: new OwnerPipeDirectory(),
          ttyTable,
          ttys,
          jobControl: createLogicalStopStore((imageKey) => this.resolveLiveImageRow(imageKey)),
          threads: new OwnerThreads({
            allocateTaskId: () => root.identities.pid(),
            holdForCopy: (key, released) => this.track(key, released),
            jobStopped: (logicalPid) => {
              const owner = this.roots.get(message.key)
              return owner ? isLogicalProcessStopped(owner, logicalPid) : false
            },
          }),
          vfsAllocator: message.vfsAllocator,
          imageParks: new Map(),
          spawnStartReceipts: createSpawnStartReceiptStore(),
          timers: createOwnerTimerStore(() => this.roots.get(message.key), {
            onFatal: (ownerRoot, fatalPids, signal) =>
              this.handleTimerFatal(ownerRoot, fatalPids, signal),
          }),
          bootState:
            directoryReaperPid(message.directory) !== 0 ? BootState.RUNNING : BootState.NONE,
          onSignalPublished: (pid, signal) =>
            this.epollWatches.notifySignal(message.key, pid, signal),
          ...(message.machineId === undefined ? {} : { machineId: message.machineId }),
          ...(message.acknowledgeSignals ? { acknowledgeSignals: true } : {}),
          ...(message.fenceForkContexts ? { fenceForkContexts: true } : {}),
        }
        this.roots.set(message.key, root)
        bindRootContext(message.directory, message.slot, message.pid, message.contextKey)
        return
      }
      case OwnerControlType.RELEASE_ROOT:
        this.releaseRoot(message.key)
        return
      case OwnerControlType.EXEC_SEAL:
        this.postPageMessage(
          execSeal(
            message,
            this.roots.get(message.root),
            this.images.get(message.key),
            this.threadSpawns,
          ),
        )
        return
      case OwnerControlType.EXEC_COMMIT: {
        const root = this.roots.get(message.root)
        const reply = execCommit(message, root)
        if (root && reply.fatal) this.reconcileRootLifecycles(root)
        this.postPageMessage(reply)
        return
      }
      case OwnerControlType.SIGNAL_PID:
        this.handlePageSignal(message.id, message.root, (root) =>
          servePageSignalPid(root, message.pid, message.signal),
        )
        return
      case OwnerControlType.SIGNAL_JOB:
        this.handlePageSignal(message.id, message.root, (root) =>
          servePageSignalJob(root, message.job, message.signal),
        )
        return
      case OwnerControlType.SIGNAL_TARGETS:
        this.handlePageSignal(message.id, message.root, (root) =>
          servePageSignalTargets(root, message.targets, message.signal),
        )
        return
      case OwnerControlType.SIGNAL_ACK:
        this.acknowledgeSignal(message.id, message.ok, message.errno)
        return
      case OwnerControlType.RESTORE:
        this.restoreTransport?.receive(message.event)
        return
      case OwnerControlType.IMAGE:
        this.register(message)
        return
      case OwnerControlType.ADMIT_THREAD:
        this.admitThread(message)
        return
      case OwnerControlType.THREAD_READY:
        this.threadSpawns?.ready(message.key)
        return
      case OwnerControlType.THREAD_FAILED:
        this.threadSpawns?.failed(message.ticket)
        return
      case OwnerControlType.RETIRE_IMAGE:
        this.retire(message.key)
        return
      case OwnerControlType.IMAGE_STOPPED:
        this.imageStopped(message)
        return
      case OwnerControlType.PIPE_REGISTER:
        this.roots.get(message.root)?.pipeDirectory.register(message.pipe)
        this.fence.changed()
        return
      case OwnerControlType.PIPE_RETIRE:
        this.handlePipeRetire(message)
        return
      case OwnerControlType.PIPE_NOTICE:
        this.noticeReceived(message.image, message.seq)
        return
      case OwnerControlType.TTY_RETAIN_TRANSFER:
        this.hostTty.retainTransfer(message, (root, key) => this.epochHolder(root, key))
        return
      case OwnerControlType.TTY_RELEASE_TRANSFER:
        this.roots.get(message.root)?.ttys.releaseTransfer(message.transferId)
        return
      case OwnerControlType.TTY_RELEASE_HOLD:
        this.releaseTtyHold(message.contextKey, message.endpointId)
        return
      case OwnerControlType.TTY_SESSION_LEADER_EXIT:
      case OwnerControlType.TTY_PROCESS_EXIT:
        this.handleTtyLifecycleExit(message.root)
        return
      case OwnerControlType.HOST_TTY_OPEN:
        this.hostTty.open(message)
        return
      case OwnerControlType.HOST_TTY_WRITE:
        this.hostTty.write(message)
        return
      case OwnerControlType.HOST_TTY_READ:
        this.hostTty.read(message)
        return
      case OwnerControlType.HOST_TTY_READ_CANCEL:
        this.hostTty.cancelRead(message)
        return
      case OwnerControlType.HOST_TTY_RESIZE:
        this.hostTty.resize(message)
        return
      case OwnerControlType.HOST_TTY_CLOSE_AND_DRAIN:
        this.hostTty.closeAndDrain(message)
        return
      case OwnerControlType.HOST_TTY_CLOSE:
        this.roots.get(message.root)?.ttys.closeHold(HOST_TTY_IMAGE_KEY, message.endpointId)
        return
      case OwnerControlType.FORK_CONTEXT_FENCED:
      case OwnerControlType.FORK_CONTEXT_RESUMED:
        this.forkFence.acknowledge(message.id, message.ok, message.errno)
        return
      case OwnerControlType.CONFIRM_PROCESS:
        this.handleConfirmProcess(message)
        return
      case OwnerControlType.BOOT_FORCE_STOP:
        this.handleBootForceStop(message)
        return
      case OwnerControlType.SIGNALFD_SET_MASK:
        this.signalfdMasks.set(message.ofdId, message.mask)
        this.postPageMessage({ type: OwnerPageType.SIGNALFD_MASK_ACK, id: message.id })
        return
      case OwnerControlType.SIGNALFD_DELETE_MASK:
        this.signalfdMasks.delete(message.ofdId)
        return
      case OwnerControlType.EPOLL_WATCH_SIGNAL:
        this.epollWatches.watchSignal(message.pid, message.watching)
        if (message.id !== undefined) {
          this.postPageMessage({ type: OwnerPageType.SIGNALFD_MASK_ACK, id: message.id })
        }
        return
      case OwnerControlType.EPOLL_WATCH_TTY:
        this.epollWatches.watchTty(message.watching)
        if (message.id !== undefined) {
          this.postPageMessage({ type: OwnerPageType.SIGNALFD_MASK_ACK, id: message.id })
        }
        return
      case OwnerControlType.EPOLL_SIGNAL_ACK:
        this.epollWatches.acknowledge(message.id)
        return
    }
  }

  private handlePipeRetire(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.PIPE_RETIRE }>,
  ): void {
    const directory = this.roots.get(message.root)?.pipeDirectory
    directory?.retire(message.id)
    if (directory) this.fence.retired(directory, message.id)
    else this.fence.changed()
    this.postPageMessage({
      type: OwnerPageType.PIPE_RETIRED,
      root: message.root,
      id: message.id,
    })
  }

  private handleTtyLifecycleExit(rootKey: number): void {
    const root = this.roots.get(rootKey)
    if (root) this.reconcileRootLifecycles(root)
  }

  private handleConfirmProcess(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.CONFIRM_PROCESS }>,
  ): void {
    const root = this.roots.get(message.root)
    if (!root) {
      this.postPageMessage({
        type: OwnerPageType.PROCESS_CONFIRMED,
        id: message.id,
        root: message.root,
        pid: message.pid,
        job: 0,
        autoReaped: false,
      })
      return
    }
    const retire: unknown = message.retire
    this.sampleProcessUsage(root, message.pid)
    const confirmed = serveChildConfirmed(root, message.slot, message.pid, retire === true)
    this.postPageMessage({
      type: OwnerPageType.PROCESS_CONFIRMED,
      id: message.id,
      root: root.key,
      pid: confirmed.pid,
      job: confirmed.job,
      autoReaped: confirmed.autoReaped,
      ...(confirmed.adoptedAutoReaped ? { adoptedAutoReaped: confirmed.adoptedAutoReaped } : {}),
    })
    this.checkBootInitExit(root)
  }

  private handleBootForceStop(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.BOOT_FORCE_STOP }>,
  ): void {
    const root = this.roots.get(message.root)
    if (!root) {
      this.postPageMessage({
        type: OwnerPageType.BOOT_FORCE_STOPPED,
        id: message.id,
        root: message.root,
        outcome: { kind: BootOutcomeKind.STOPPED },
      })
      return
    }
    this.cancelPendingWork(root)
    this.continuations?.dispose(root)
    const transition = transitionBootOnForceStop(root)
    this.publishBootTransition(root, transition)
    this.postPageMessage({
      type: OwnerPageType.BOOT_FORCE_STOPPED,
      id: message.id,
      root: root.key,
      outcome: transition.outcome,
    })
  }

  private imageStopped(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.IMAGE_STOPPED }>,
  ): void {
    const { root: rootKey, key, pid, generation, logicalPid } = message
    const root = this.roots.get(rootKey)
    if (!root) return
    if (key === undefined) root.threads?.epochStopped(pid, generation)
    else root.threads?.imageStopped(key)
    // Keep the member until the last stop witness, including the gap before a successor joins.
    if (!root.threads?.epochLive(pid, generation) && !execHoldsMember(root, pid, generation))
      removeLogicalMember(root, logicalPid, pid, generation)
    this.reconcileRootLifecycles(root)
    this.checkBootInitExit(root)
  }

  private checkBootInitExit(root: OwnerRoot): void {
    const transition = transitionBootOnInitExit(root)
    if (!transition) return
    this.cancelPendingWork(root)
    this.continuations?.dispose(root)
    this.publishBootTransition(root, transition)
  }

  private publishBootTransition(root: OwnerRoot, transition: BootTransitionResult): void {
    const forced = transition.forcedSignals
    if (forced && forced.pids.length > 0) this.postSignalNotice(root.key, forced)
    if (transition.transitioned) {
      this.postPageMessage({
        type: OwnerPageType.BOOT_TRANSITION,
        root: root.key,
        outcome: transition.outcome,
      })
    }
  }

  /** A final report can outrun the doorbell. Sample every image before its row is collectible. */
  private sampleProcessUsage(root: OwnerRoot, pid: number): void {
    for (const image of this.images.values()) {
      if (image.root === root && image.handle.pid === pid) image.lane.sampleUsage?.()
    }
  }

  /** Sequence state exists only while the image is registered; a late forward never recreates it. */
  private noticeReceived(key: number, seq: number): void {
    const received = this.received.get(key)
    if (received === undefined || !(seq > received)) return
    this.received.set(key, seq)
    this.fence.changed()
  }

  private refuseImage(message: {
    readonly key: number
    readonly parkLane?: SharedArrayBuffer
    readonly kickPort?: MessagePort
  }): void {
    refuseStartPermit(message.parkLane)
    if (!message.kickPort) return
    // ProcessOwnerHost.flush sends the doorbell before any image. Without it there is no
    // live registration channel to deliver a matching retirement.
    if (!this.doorbell) {
      message.kickPort.close()
      return
    }
    this.doorbell.holdRefusedKick(message.key, message.kickPort)
  }

  private register(message: MainRegistration): void {
    if (message.restore) {
      if (!this.restoreTransport?.attach(message, message.restore)) this.refuseImage(message)
      return
    }
    const root = this.roots.get(message.root)
    if (!root || !this.doorbell || (message.parkLane && !isBootAdmissionOpen(root))) {
      this.refuseImage(message)
      return
    }
    const image = this.mainImage(root, message)
    const row = this.liveRow(image)
    if (message.parkLane && !admitsMainImage(image, row)) {
      this.refuseImage(message)
      return
    }
    if (message.ttyTransfers && !adoptImageTtyTransfers(root, image, message.ttyTransfers)) {
      this.refuseImage(message)
      return
    }
    this.installMain(image, message, row)
  }

  private mainImage(root: OwnerRoot, message: MainRegistration, restored = false): OwnerImage {
    const threaded = restored ? ContinuationKind.PRE_EXEC : ContinuationKind.THREADED
    const profile = message.copyControl ? threaded : ContinuationKind.PRIVATE
    const lane = new OwnerLaneView({ lane: message.lane, body: message.body })
    const park =
      message.parkLane && message.parkLane.byteLength >= 4
        ? new Int32Array(message.parkLane, 0, 1)
        : undefined
    return {
      key: message.key,
      holder: message.key,
      root,
      handle: { directory: message.directory, slot: message.slot, pid: message.pid },
      generation: message.generation,
      contextKey: message.contextKey,
      ...(message.vfsLaneId === undefined ? {} : { vfsLaneId: message.vfsLaneId }),
      caller: message.caller,
      ...(message.cgroup === undefined ? {} : { cgroup: message.cgroup }),
      ...(message.hostPrograms === undefined ? {} : { hostPrograms: message.hostPrograms }),
      ...(message.commandTransfer ? { commandTransfer: message.commandTransfer } : {}),
      ...(message.hostCommand ? { hostCommand: true } : {}),
      ...(message.continuation ? { continuation: profile } : {}),
      lane,
      ...(park ? { park } : {}),
      retired: false,
    }
  }

  private installMain(
    image: OwnerImage,
    message: MainRegistration,
    row = this.liveRow(image),
  ): void {
    const { root, park, lane } = image
    if (park) addImagePark(root, message.pid, park)
    this.images.set(message.key, image)
    this.received.set(message.key, 0)
    if (row && !isSyntheticRootRow(root.directory, row))
      addLogicalMember(
        root,
        row.processIdentity.pid,
        message.slot,
        message.pid,
        message.generation,
        row,
      )
    // A launched CPU image (it has a park lane; page-held command and embedder channels do not)
    // has its permit decided in this turn, after the member joined any job stop in progress.
    if (message.parkLane) {
      if (row) lane.sampleUsage = imageUsage(image.handle, message.parkLane)
      root.threads?.registerMain({
        key: message.key,
        handle: image.handle,
        generation: message.generation,
        parkLane: message.parkLane,
        copyControl: message.copyControl,
        ...(row ? { row } : {}),
      })
      // A deferred successor is already quiescent. It cannot ring the doorbell
      // with a stop acknowledgement until the owner grants its permit.
      reconcilePendingLogicalStops(root)
    }
    // The image may have published before its registration arrived: adding it scans it.
    this.doorbell!.add(message.key, lane, message.kickPort)
  }

  /**
   * Admit a secondary thread into its main image's epoch. The thread image shares the main
   * image's process, credentials and TTY holder; its permit starts pending and is decided by the
   * thread set. A main image that retired or an epoch that no longer admits refuses the permit,
   * so the thread's Worker returns without running guest code.
   */
  private admitThread(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.ADMIT_THREAD }>,
  ): void {
    const main = this.images.get(message.mainImage)
    const threads = main?.root.threads
    const row = main && !main.retired ? this.liveRow(main) : undefined
    if (
      !main ||
      !row ||
      !threads ||
      !this.doorbell ||
      !this.threadSpawns ||
      !isBootAdmissionOpen(main.root)
    ) {
      this.refuseImage(message)
      return
    }
    const admission = {
      key: message.key,
      parkLane: message.parkLane,
      copyControl: message.copyControl,
    }
    let binding: ReturnType<OwnerThreadSpawns["bind"]>
    try {
      binding = this.threadSpawns.bind(message.ticket, main.handle.pid, admission)
    } catch (error) {
      if (!(error instanceof ProcessError)) throw error
      this.refuseImage(message)
      return
    }
    const lane = new OwnerLaneView({ lane: message.lane, body: message.body })
    const park = new Int32Array(message.parkLane, 0, 1)
    const image: OwnerImage = {
      ...threadImageBase(main),
      key: message.key,
      lane,
      park,
      retired: false,
      startArg: binding.startArg,
      ...(binding.signals ? { threadSignals: binding.signals } : {}),
    }
    lane.sampleUsage = imageUsage(main.handle, message.parkLane)
    addImagePark(main.root, main.handle.pid, park)
    this.images.set(message.key, image)
    this.received.set(message.key, 0)
    threads.settlePermits(main.handle.pid, row)
    this.doorbell.add(message.key, lane, message.kickPort)
  }

  /**
   * Release one hold of `endpointId` for the epoch whose images run in fs context `contextKey`.
   * The hold record is the once-only guard: an epoch that ended (exit or exec) dropped its record
   * as it retired, so a release that arrives after that finds nothing and does nothing.
   */
  private releaseTtyHold(contextKey: ContextKey, endpointId: number): void {
    for (const image of this.images.values()) {
      if (image.contextKey !== contextKey) continue
      image.root.ttys.closeHold(image.holder, endpointId)
      return
    }
  }

  private liveRow(image: OwnerImage): ReturnType<typeof directoryState> | undefined {
    try {
      return directoryState(image.handle)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      return undefined
    }
  }

  private onDoorbellWake(): void {
    for (const root of this.roots.values()) {
      if (root.ttys.parkedWaiterCount > 0) root.ttys.pruneCancelledWaiters()
      reconcilePendingLogicalStops(root)
      root.threads?.reconcileCopies()
      this.continuations?.reconcile(root)
    }
  }

  private reconcileRootLifecycles(root: OwnerRoot): void {
    reconcileOwnerGroupLifecycles(root, (outcome) => this.postSignalNotice(root.key, outcome))
    root.threads?.reconcileCopies()
    this.continuations?.reconcile(root)
    if (!this.kernel?.hasPendingStages) return
    for (const image of this.images.values()) {
      if (image.root !== root || !image.spawnCancel) continue
      if (!this.isImageCurrent(image)) image.spawnCancel.abort()
    }
  }

  private resolveLiveImageRow(imageKey: number): ReturnType<typeof directoryState> | undefined {
    const image = this.images.get(imageKey)
    if (!image || !this.isImageCurrent(image)) return undefined
    try {
      return directoryState(image.handle)
    } catch {
      return undefined
    }
  }

  /**
   * The terminal holder of the epoch that image `key` belonged to, while an unretired image of
   * `root` still shares it. A retired main's key names its epoch until the last image retires.
   */
  private epochHolder(root: OwnerRoot, key: number): number | undefined {
    const holder = this.images.get(key)?.holder ?? key
    for (const image of this.images.values()) {
      if (image.root === root && !image.retired && image.holder === holder) return holder
    }
    return undefined
  }

  /** One claimed request from the doorbell's scan, served as its own task. */
  private serve(key: number, request: OwnerRequestCopy): void {
    const image = this.images.get(key)
    if (!image || image.retired) return
    this.track(key, this.imageRequest(image, request))
  }

  private track(key: number, request: Promise<unknown>): void {
    const requests = this.inflight.get(key) ?? new Set<Promise<unknown>>()
    this.inflight.set(key, requests)
    requests.add(request)
    const settled = () => void requests.delete(request)
    void request.then(settled, settled)
  }

  /**
   * Closed to new work at once. The page hears of it once every image of the root is retired,
   * so nothing here still holds the root's buffers, and the work they accepted has finished.
   */
  private releaseRoot(key: number): void {
    const root = this.roots.get(key)
    if (root) {
      this.cancelPendingWork(root)
      this.continuations?.dispose(root)
    }
    root?.pipeDirectory.clear()
    root?.ttys.dispose()
    root?.timers?.dispose()
    this.roots.delete(key)
    this.releasedRoots.add(key)
    this.releaseRootSignalAcks(key)
    this.forkFence.releaseRoot(key)
    this.hostTty.cancelRoot(key)
    this.rootUnreferenced(key)
  }

  private handleTimerFatal(root: OwnerRoot, fatalPids: readonly number[], signal: number): void {
    if (this.faulted || !this.live(root)) return
    this.reconcileRootLifecycles(root)
    this.postPageMessage({
      type: OwnerPageType.SIGNAL_NOTICE,
      root: root.key,
      pids: fatalPids,
      fatalPids,
      signal,
    })
  }

  private acknowledgeSignal(id: number, ok: boolean, errno?: number): void {
    const pending = this.signalAcks.get(id)
    if (!pending) return
    this.signalAcks.delete(id)
    pending.resolve(ok ? 0 : -(errno ?? WASI_EIO))
  }

  private releaseRootSignalAcks(root: number): void {
    for (const [id, pending] of Array.from(this.signalAcks)) {
      if (pending.root !== root) continue
      this.signalAcks.delete(id)
      pending.resolve(-ProcessErrno.SRCH)
    }
    this.epollWatches.releaseRoot(root)
  }

  private releaseAllSignalAcks(): void {
    for (const pending of Array.from(this.signalAcks.values())) pending.resolve(-WASI_EIO)
    this.signalAcks.clear()
    this.epollWatches.releaseAll()
  }

  private handlePageSignal(
    id: number,
    rootKey: number,
    run: (root: OwnerRoot) => {
      readonly found: boolean
      readonly delivered: boolean
      readonly pids: readonly number[]
      readonly fatalPids: readonly number[]
    },
  ): void {
    this.postPageMessage(
      buildPageSignalReply(id, this.roots.get(rootKey), run, (root) =>
        this.reconcileRootLifecycles(root),
      ),
    )
  }

  private rootUnreferenced(key: number): void {
    if (!this.releasedRoots.has(key)) return
    for (const image of this.images.values()) if (image.root.key === key) return
    this.releasedRoots.delete(key)
    this.postPageMessage({ type: OwnerPageType.ROOT_RETIRED, key })
  }

  /** False once the page released `root`: its buffers take no new work. */
  private live(root: OwnerRoot): boolean {
    return this.roots.get(root.key) === root
  }

  private cancelPendingWork(root?: OwnerRoot): void {
    if (root) root.threads?.cancelCopies()
    else for (const active of this.roots.values()) active.threads?.cancelCopies()
    for (const image of this.images.values()) {
      if (root && image.root !== root) continue
      const cancel = (image.spawnCancel ??= new AbortController())
      cancel.abort()
    }
  }

  /** Closed to new claims at once; a turn already accepted finishes and its reply goes nowhere. */
  private retire(key: number): void {
    const image = this.images.get(key)
    if (image?.retired) return
    const rollback = this.continuations?.retire(key)
    if (image) {
      image.lane.sampleUsage?.()
      image.lane.sampleUsage = undefined
      image.retired = true
      image.spawnCancel?.abort()
      image.root.threads?.retire(key)
      this.threadSpawns?.retired(key)
      clearImagePark(image, true)
    }
    this.doorbell?.delete(key)
    this.doorbell?.rescan()
    // Ends the image's claimed fences: their sequence state goes with the image.
    this.received.delete(key)
    this.fence.changed()
    if (image) {
      // The epoch's terminal holds outlive its main image while another of its images runs, as a
      // secondary thread's exec does until its snapshot transfers them.
      image.root.ttys.cancelImageWaiters(key)
      if (this.epochHolder(image.root, image.holder) === undefined)
        image.root.ttys.releaseHolds(image.holder)
      this.reconcileRootLifecycles(image.root)
      this.checkBootInitExit(image.root)
    }
    const requests = Array.from(this.inflight.get(key) ?? [])
    if (rollback) requests.push(rollback)
    void Promise.allSettled(requests)
      .then(() => this.settleRetiredFork(image))
      .then((settled) => {
        if (!settled || this.faulted) return
        this.images.delete(key)
        this.inflight.delete(key)
        this.postPageMessage({ type: OwnerPageType.IMAGE_SETTLED, key })
        if (image) this.rootUnreferenced(image.root.key)
      })
  }

  private settleRetiredFork(image: OwnerImage | undefined): Promise<boolean> {
    if (this.faulted) return Promise.resolve(false)
    if (!image) return Promise.resolve(true)
    return retireForkReservation(image, {
      ...(this.kernel ? { kernel: this.kernel } : {}),
      fault: (error) => this.faultOwner(error),
      forkDisposed: (imageKey, pid) => {
        this.postPageMessage({ type: OwnerPageType.FORK_DISPOSED, key: imageKey, pid })
      },
      fenceForkContext: (img) =>
        img.root.fenceForkContexts && !this.faulted
          ? this.forkFence.fence(img.root.key, img.key).catch(() => {})
          : Promise.resolve(),
    })
  }

  private async imageRequest(image: OwnerImage, copy: OwnerRequestCopy): Promise<void> {
    const lane = image.lane
    const id = copy.id
    let result: number
    let replyPayload: Uint8Array | undefined
    let isTtyOp = false
    let emitRefused = true
    try {
      if (this.faulted || !this.live(image.root))
        throw new ProcessError(ProcessErrno.SRCH, "process owner no longer serves this image")
      if ("errno" in copy) throw new ProcessError(copy.errno, "request body is invalid")
      const frame = decodeOwnerRequestFrame(copy.body, copy.length)
      switch (frame.kind) {
        case OwnerRequestKind.SPAWN:
          result = await this.claimedSpawn(image, lane, id, frame.body)
          break
        case OwnerRequestKind.KILL_PID:
          emitRefused = false
          result = await this.claimedSignal(image, () =>
            serveGuestKillPid(image, frame.pid, frame.signal),
          )
          break
        case OwnerRequestKind.KILL_JOB:
          emitRefused = false
          result = await this.claimedSignal(image, () =>
            serveGuestKillJob(image, frame.job, frame.signal),
          )
          break
        case OwnerRequestKind.SETPGID:
          emitRefused = false
          result = await this.claimedGroupChange(image, () =>
            serveGuestSetpgid(image, frame.pid, frame.pgid),
          )
          break
        case OwnerRequestKind.SETSID:
          emitRefused = false
          result = await this.claimedGroupChange(image, () => serveGuestSetsid(image))
          break
        case OwnerRequestKind.KILL_GROUP:
          emitRefused = false
          result = await this.claimedSignal(image, () =>
            serveGuestKillGroup(image, frame.pgid, frame.signal),
          )
          break
        case OwnerRequestKind.SIGNAL_DISPOSITION:
          emitRefused = false
          result = await this.claimedStopControl(image, (preSwept) =>
            serveGuestSignalDisposition(image, frame.signal, frame.mode, preSwept),
          )
          break
        case OwnerRequestKind.SIGNAL_MASK:
          emitRefused = false
          ;({ result, replyPayload } = await this.claimedSignalMaskReply(
            image,
            frame.how,
            frame.set,
          ))
          break
        case OwnerRequestKind.DEFAULT_STOP:
          emitRefused = false
          result = await this.claimedStopControl(image, (preSwept) =>
            serveGuestDefaultStop(image, frame.signal, preSwept),
          )
          break
        case OwnerRequestKind.START_STATUS:
          emitRefused = false
          checkSignalCaller(image)
          result = readSpawnStartReceipt(image.root, image.handle.pid, frame.pid)
          break
        case OwnerRequestKind.RELEASE_START_STATUS:
          emitRefused = false
          checkSignalCaller(image)
          result = releaseSpawnStartReceipt(image.root, image.handle.pid, frame.pid)
          break
        case OwnerRequestKind.ITIMER_GET:
        case OwnerRequestKind.ITIMER_SET:
        case OwnerRequestKind.TIMER_CREATE:
        case OwnerRequestKind.TIMER_SETTIME:
        case OwnerRequestKind.TIMER_GETTIME:
        case OwnerRequestKind.TIMER_GETOVERRUN:
        case OwnerRequestKind.TIMER_DELETE:
        case OwnerRequestKind.CLAIM_TIMER_SIGNAL:
          emitRefused = false
          checkSignalCaller(image)
          ;({ result, replyPayload } = serveTimerOwnerRequest(image, frame))
          break
        case OwnerRequestKind.TTY_OPENPT:
        case OwnerRequestKind.TTY_OPEN_PEER:
        case OwnerRequestKind.TTY_OPEN_SLAVE:
        case OwnerRequestKind.TTY_OPEN_CTTY:
        case OwnerRequestKind.TTY_READ:
        case OwnerRequestKind.TTY_WRITE:
        case OwnerRequestKind.TTY_IOCTL:
        case OwnerRequestKind.TTY_CLOSE:
        case OwnerRequestKind.TTY_DESCRIBE: {
          emitRefused = false
          isTtyOp = true
          const ttyReply = serveGuestTtyRequest(image, frame, this.isImageCurrent(image), () =>
            this.ttyParkContext(image, lane, id),
          )
          if (ttyReply.parked) return
          result = ttyReply.result
          replyPayload = ttyReply.replyPayload
          break
        }
        case OwnerRequestKind.THREAD_SPAWN:
          emitRefused = false
          result = await this.threadSpawn(image, frame.startArg, frame.rooted)
          break
        case OwnerRequestKind.THREAD_ID_OF:
          emitRefused = false
          result = this.threadIdOf(image, frame.selector)
          break
        case OwnerRequestKind.THREAD_KILL:
          emitRefused = false
          result = await this.claimedThreadKill(image, frame.selector, frame.signal)
          break
        case OwnerRequestKind.THREAD_SIGNAL_CLAIM:
          emitRefused = false
          result = hasThreadSignals(image) ? serveThreadSignalClaim(image) : -ProcessErrno.INVAL
          break
        case OwnerRequestKind.THREAD_SIGNAL_PENDING:
          emitRefused = false
          if (!hasThreadSignals(image)) throw new ProcessError(ProcessErrno.INVAL, "not a thread")
          result = 0
          replyPayload = encodeSignalMaskReply(serveThreadSignalPending(image))
          break
        case OwnerRequestKind.CONTINUATION_RESERVE:
        case OwnerRequestKind.CONTINUATION_FINISH: {
          const reserving = frame.kind === OwnerRequestKind.CONTINUATION_RESERVE
          emitRefused = reserving
          const reply = reserving
            ? await this.reserveContinuation(image, id, frame.body, () => {
                emitRefused = false
              })
            : await (this.continuations?.finish(image, frame.reserveId, frame.errno, (pid) => {
                lane.complete(id, pid)
                wakeDirectory(image.handle.directory)
                if (image.park) wakeParkWord(image.park)
              }) ?? -ENOSYS)
          if (reply === undefined || !this.isImageCurrent(image)) return
          result = reply
          break
        }
        case OwnerRequestKind.FORK_RESERVE:
          emitRefused = false
          result = this.continuations?.pending(image)
            ? -ProcessErrno.AGAIN
            : await serveForkReserve(image, this.forkHost())
          break
        case OwnerRequestKind.FORK_CANCEL:
          emitRefused = false
          result = await serveForkCancel(image, frame.reservationPid, this.forkHost())
          break
        case OwnerRequestKind.FORK_EXIT:
          emitRefused = false
          result = await serveForkExit(
            image,
            frame.reservationPid,
            frame.outcomeKind,
            frame.outcomeCode,
            this.forkHost(),
            { id },
          )
          break
        case OwnerRequestKind.FORK_EXEC:
          result = await this.claimedForkExec(
            image,
            lane,
            id,
            frame.reservationPid,
            frame.signals,
            frame.body,
          )
          break
        case OwnerRequestKind.REBOOT:
          emitRefused = false
          result = this.serveGuestReboot(image, frame.cmd)
          break
        case OwnerRequestKind.CLAIM_SIGNALFD: {
          emitRefused = false
          const claimed = serveClaimSignalfd(
            image,
            this.signalfdMasks,
            frame.ofdId,
            frame.maxRecords,
          )
          result = claimed.result
          replyPayload = claimed.replyPayload
          break
        }
        default:
          throw new ProcessError(ProcessErrno.INVAL, "unknown owner request kind")
      }
    } catch (error) {
      // A fault ends the turn with no disposition: the page drops the dead owner's messages.
      if (error instanceof OwnerFaulted) return
      result = -spawnError(error).errno
    }
    if (this.faulted) return
    // Every claimed spawn (or undecodable frame that may have posted an attachment) gets one
    // disposition before DONE: a payload, or this refusal. Non-attachment ops emit neither.
    if (
      emitRefused &&
      result < 0 &&
      !this.postPageMessage({ type: OwnerPageType.REFUSED, key: image.key, id })
    )
      return
    lane.complete(id, result, isTtyOp ? (replyPayload ?? EMPTY_TTY_REPLY) : replyPayload)
    wakeDirectory(image.handle.directory)
    if (image.park) wakeParkWord(image.park)
  }

  private isImageCurrent(image: OwnerImage): boolean {
    if (image.retired || this.faulted || !this.live(image.root)) return false
    try {
      const state = directoryState(image.handle)
      return (
        controlLoad(state.imageAdmission) === image.generation &&
        readOutcome(state.signals.outcome) === null
      )
    } catch {
      return false
    }
  }

  private resolveLiveTtyCaller(imageKey: number): TtyCaller | undefined {
    const image = this.images.get(imageKey)
    if (!image || !this.isImageCurrent(image)) return undefined
    try {
      return buildOwnerTtyCaller(image, true)
    } catch {
      return undefined
    }
  }

  private ttyParkContext(image: OwnerImage, lane: OwnerLaneView, id: number): TtyParkContext {
    return createTtyParkContext(
      image,
      lane,
      id,
      () => this.isImageCurrent(image),
      () => this.faulted,
    )
  }

  private async claimedGroupChange(
    image: OwnerImage,
    run: () => GroupChangeOutcome,
  ): Promise<number> {
    const outcome = run()
    if (outcome.swept.length > 0) {
      // Wait for host reconciliation of unrelated swept jobs, without overwriting an
      // already-committed membership mutation or POSIX error with an unrelated ack failure.
      await this.claimedSignal(image, () => ({
        pids: outcome.swept,
        fatalPids: outcome.swept,
        signal: Signal.SIGKILL,
      }))
    }
    this.reconcileRootLifecycles(image.root)
    return outcome.result
  }

  private async claimedStopControl(
    image: OwnerImage,
    run: (preSwept: readonly number[]) => {
      readonly result: number
      readonly fatalPids: readonly number[]
      readonly fatalSignal: number
    },
  ): Promise<number> {
    const preSwept = checkSignalCaller(image)
    const outcome = run(preSwept)
    if (outcome.fatalPids.length > 0) {
      await this.claimedSignal(image, () => ({
        pids: outcome.fatalPids,
        fatalPids: outcome.fatalPids,
        signal: outcome.fatalSignal,
      }))
    }
    return outcome.result
  }

  private async claimedSignalMaskReply(
    image: OwnerImage,
    how: number,
    set: bigint | undefined,
  ): Promise<{ readonly result: number; readonly replyPayload: Uint8Array }> {
    // A shared secondary's mask is its own: no closing job holds it up.
    if (hasThreadSignals(image)) {
      const outcome = serveThreadSignalMask(image, how, set)
      if (outcome.fatalPids.length > 0) {
        await this.claimedSignal(image, () => ({
          pids: outcome.fatalPids,
          fatalPids: outcome.fatalPids,
          signal: outcome.fatalSignal,
        }))
      }
      return { result: 0, replyPayload: encodeSignalMaskReply(outcome.previous) }
    }
    const preSwept = checkSignalCaller(image)
    const outcome = serveGuestSignalMask(image, how, set, preSwept)
    if (outcome.fatalPids.length > 0) {
      await this.claimedSignal(image, () => ({
        pids: outcome.fatalPids,
        fatalPids: outcome.fatalPids,
        signal: outcome.fatalSignal,
      }))
    }
    return { result: outcome.result, replyPayload: encodeSignalMaskReply(outcome.previous) }
  }

  private async claimedSignal(image: OwnerImage, run: () => GuestSignalOutcome): Promise<number> {
    const { value: outcome, batch } = this.epollWatches.collect(run)
    if (outcome.fatalPids.length > 0) this.reconcileRootLifecycles(image.root)
    if (outcome.pids.length === 0) {
      await this.epollWatches.flush(batch)
      return 0
    }
    const waitAck = image.root.acknowledgeSignals === true && outcome.fatalPids.length > 0
    if (!waitAck) {
      this.postSignalNotice(image.root.key, outcome)
      await this.epollWatches.flush(batch)
      return 0
    }
    const ack = this.nextSignalAck++
    const acknowledged = Promise.withResolvers<number>()
    this.signalAcks.set(ack, { root: image.root.key, resolve: acknowledged.resolve })
    try {
      this.postSignalNotice(image.root.key, outcome, ack)
    } catch (error) {
      this.signalAcks.delete(ack)
      throw error
    }
    const [res] = await Promise.all([acknowledged.promise, this.epollWatches.flush(batch)])
    return res
  }

  private postSignalNotice(root: number, outcome: GuestSignalOutcome, ack?: number): void {
    const posted = this.postPageMessage({
      type: OwnerPageType.SIGNAL_NOTICE,
      root,
      pids: outcome.pids,
      fatalPids: outcome.fatalPids,
      signal: outcome.signal,
      ...(ack === undefined ? {} : { ack }),
    })
    if (!posted) throw new OwnerFaulted()
  }

  /**
   * Before turn P: a request whose launch attachment was not posted first is refused, then
   * the fence waits for the registration of any pipe it names that the owner lacks.
   */
  private async claimedSpawn(
    image: OwnerImage,
    lane: OwnerLaneView,
    id: number,
    request: unknown,
  ): Promise<number> {
    if (bodyNeedsAttachment(request) && lane.attached() !== id)
      throw new ProcessError(ProcessErrno.INVAL, "spawn attachment was not posted")
    const named = namedPipeIds(request)
    if (named.length) await this.fence.wait(image, lane, named)
    return this.spawn(image, request, { id })
  }

  private async reserveContinuation(
    image: OwnerImage,
    id: number,
    body: OwnerRequestBody,
    claimed: () => void,
  ) {
    const kernel = this.kernel
    if (
      !kernel ||
      !this.doorbell ||
      (!this.page.continuation && !(this.page.restoreTransport && image.continuation))
    )
      return -ENOSYS
    if (!this.continuations) {
      const { OwnerContinuations, RestoreTransport } = await import("./continuation/attempt.ts")
      const page =
        this.page.continuation ??
        (this.restoreTransport ??= new RestoreTransport((event) => {
          if (!this.postPageMessage({ type: OwnerPageType.RESTORE, event }))
            throw new OwnerFaulted()
        }))
      this.continuations ??= new OwnerContinuations({
        kernel,
        page,
        prepareMain: (root, message) => {
          if (!this.live(root) || this.images.has(message.key) || root.threads?.image(message.key))
            throw new ProcessError(ProcessErrno.AGAIN, "restore image key is not available")
          const child = this.mainImage(root, message, true)
          return () => this.installMain(child, message)
        },
        refuse: (registration) => this.refuseImage(registration),
        discard: (key, id) => {
          this.postPageMessage({ type: OwnerPageType.REFUSED, key, id })
        },
        failedCleanup: (parent, attempt, error) =>
          this.failedContinuationCleanup(parent, attempt, error),
        fault: (error) => this.faultOwner(error),
        ...(this.barrier ? { barrier: this.barrier } : {}),
      })
    }
    if (!this.isImageCurrent(image)) return
    if (this.continuations.pending(image)) return -ProcessErrno.AGAIN
    if (bodyNeedsAttachment(body) && image.lane.attached() !== id) return -ProcessErrno.INVAL
    const names = namedPipeIds(body)
    if (names.length) await this.fence.wait(image, image.lane, names)
    if (!this.isImageCurrent(image) || !this.doorbell) return
    if (!isBootAdmissionOpen(image.root) || this.kernelStopped) return -ProcessErrno.AGAIN
    const { root } = image
    root.jobControl.onResume ??= (pid) => this.continuations?.reconcile(root, pid)
    return this.continuations.reserve(image, id, body, claimed)
  }

  private failedContinuationCleanup(
    parent: OwnerImage,
    attempt: Reservation,
    error: AggregateError,
  ): void {
    // A selected exit can still be draining output. Leave publication to its writer.
    const row = this.images.get(parent.key) === parent && this.resolveLiveImageRow(parent.key)
    if (
      row &&
      epochAdmits(row.signals.arbiter, row.imageAdmission, parent.generation) &&
      selectContinuationKill(row.signals.outcome)
    ) {
      const outcome = servePageSignalPid(parent.root, parent.handle.pid, Signal.SIGKILL)
      this.postSignalNotice(parent.root.key, { ...outcome, signal: Signal.SIGKILL })
      this.reconcileRootLifecycles(parent.root)
    }
    this.postPageMessage({
      type: OwnerPageType.RESTORE,
      event: {
        kind: RestoreStep.CLEANUP_FAILED,
        attempt,
        message: error.message,
        primary: describeFailures([error.cause]),
        cleanup: describeFailures(error.errors),
      },
    })
  }

  /**
   * `thread-spawn`: reserve a thread id in the caller's epoch and ask the page for its image. The
   * caller's reply waits for the image's start report (`THREAD_READY`) or its failure.
   */
  private async threadSpawn(image: OwnerImage, startArg: number, rooted: boolean): Promise<number> {
    if (image.continuation === ContinuationKind.PRE_EXEC) return -ProcessErrno.AGAIN
    const threads = image.root.threads
    if (!threads) throw new ProcessError(ProcessErrno.NOTSUP, "the process runs no thread set")
    if (!this.threadSpawns) {
      const { OwnerThreadSpawns } = await import("./thread-spawns.ts")
      // A concurrent first spawn may already have issued tickets. Keep that same table.
      this.threadSpawns ??= new OwnerThreadSpawns()
      if (!this.isImageCurrent(image)) return -ProcessErrno.SRCH
    }
    checkSignalCaller(image)
    assertBootAdmissionOpen(image.root)
    const { payload, result } = this.threadSpawns.begin(threads, image, startArg, rooted)
    if (!this.postPageMessage({ type: OwnerPageType.THREAD_LAUNCH, payload }))
      throw new OwnerFaulted()
    return result
  }

  /**
   * `thread_id_of`: the public task of a local thread in the caller's current thread set, in this
   * turn. It reads only: no wait on the target, sweep, reservation or permit change.
   */
  private serveGuestReboot(image: OwnerImage, cmd: number): number {
    checkSignalCaller(image)
    const result = transitionBootOnReboot(image.root, cmd)
    if (!result.ok) {
      if (result.initTransition) {
        this.cancelPendingWork(image.root)
        this.continuations?.dispose(image.root)
        this.publishBootTransition(image.root, result.initTransition)
      }
      return -result.errno
    }
    this.cancelPendingWork(image.root)
    this.continuations?.dispose(image.root)
    this.publishBootTransition(image.root, result.transition)
    return 0
  }

  /** `thread_kill`: `tgkill` within the caller's process, reported like any other delivery. */
  private async claimedThreadKill(
    image: OwnerImage,
    selector: number,
    signal: number,
  ): Promise<number> {
    const threads = image.root.threads
    if (!threads) return -ENOSYS
    if (selector < MAIN_THREAD_ID || selector >= THREAD_ID_LIMIT) return -ProcessErrno.INVAL
    return this.claimedSignal(image, () => serveThreadKill(image, threads, selector, signal))
  }

  private threadIdOf(image: OwnerImage, selector: number): number {
    const threads = image.root.threads
    if (!threads) return -ENOSYS
    if (selector < MAIN_THREAD_ID || selector >= THREAD_ID_LIMIT) return -ProcessErrno.INVAL
    if (!this.isImageCurrent(image)) return -ProcessErrno.SRCH
    return threads.publicTaskId(image, selector)
  }

  private async claimedForkExec(
    image: OwnerImage,
    lane: OwnerLaneView,
    id: number,
    reservationPid: number,
    signals: import("../signals.js").ForkExecSignalInit,
    request: unknown,
  ): Promise<number> {
    if (bodyNeedsAttachment(request) && lane.attached() !== id)
      throw new ProcessError(ProcessErrno.INVAL, "fork-exec attachment was not posted")
    const named = namedPipeIds(request)
    if (named.length) await this.fence.wait(image, lane, named)
    return serveForkExec(image, reservationPid, signals, request, this.forkHost(), { id })
  }

  private forkHost(): OwnerForkHost {
    return {
      ...(this.kernel ? { kernel: this.kernel } : {}),
      launch: (payload) => this.launch(payload),
      forkDisposed: (key, pid) => {
        this.postPageMessage({ type: OwnerPageType.FORK_DISPOSED, key, pid })
      },
      fenceForkContext: (img) =>
        img.root.fenceForkContexts && !this.faulted
          ? this.forkFence.fence(img.root.key, img.key)
          : Promise.resolve(),
      resumeForkContext: (img, target) =>
        img.root.fenceForkContexts && !img.retired && !this.faulted && this.live(img.root)
          ? this.forkFence.resume(img.root.key, img.key, target)
          : Promise.resolve(),
      fault: (error) => {
        this.faultOwner(error)
        throw new OwnerFaulted()
      },
      report: (error) => reportError(error),
      ...(this.barrier ? { barrier: this.barrier } : {}),
    }
  }

  private spawn(image: OwnerImage, request: unknown, source: OwnerRequestSource): Promise<number> {
    return serveSpawn(
      image,
      request,
      {
        ...(this.kernel ? { kernel: this.kernel } : {}),
        launch: (payload) => this.launch(payload),
        report: (error) => reportError(error),
        ...(this.barrier ? { barrier: this.barrier } : {}),
      },
      source,
    )
  }

  /** A failed post faults the owner and unwinds the turn: nothing after it may run. */
  private launch(payload: OwnerLaunchPayload): void {
    if (!this.postPageMessage({ type: OwnerPageType.LAUNCH, payload })) throw new OwnerFaulted()
  }

  private postPageMessage(message: OwnerPageMessage): boolean {
    if (this.faulted) return false
    try {
      this.page.postMessage(message)
      return true
    } catch (error) {
      this.faultOwner(error)
      return false
    }
  }

  private faultOwner(error: unknown): void {
    if (this.faulted) return
    this.faulted = true
    this.cancelPendingWork()
    this.continuations?.dispose()
    this.doorbell?.stop()
    this.tick?.stop()
    this.fence.changed()
    this.releaseAllSignalAcks()
    this.forkFence.releaseAll()
    for (const image of this.images.values()) clearImagePark(image, true)
    this.hostTty.clear()
    for (const root of this.roots.values()) {
      root.ttys.dispose()
      root.timers?.dispose()
    }
    this.reportFault(error)
  }

  /** Drop the lane, then tell the page once no call holds it: the page then frees its charge. */
  private releaseKernel(kernel: LaneKernel): void {
    void kernel.stopped().then(() => {
      this.postPageMessage({ type: OwnerPageType.KERNEL_RELEASED })
    })
  }

  private reportFault(error: unknown): void {
    try {
      this.page.postMessage({ type: OwnerPageType.FAULT, message: String(error) })
    } catch {
      this.reportFatalError(error)
    }
  }

  private reportFatalError(error: unknown): void {
    if (this.page.reportError) {
      this.page.reportError(error)
      return
    }
    reportError(error)
  }
}

function reportError(error: unknown): void {
  queueMicrotask(() => {
    throw error
  })
}
