import type { FsContext } from "../kernel/process-table.js"
import { requireDiagnosticWrite } from "./lane-descriptors.js"
import { withPendingContent } from "./pending-wait.js"
import { bindMutationAuthority, releaseMutationAuthority } from "../mutation-authority.js"
import { StageCompletions } from "../kernel/stage-completions.js"
import { type AuthorityServer, dispatchAuthorityFrame } from "./authority-lane.js"
import { KickFlag, atomicsWaitAsync } from "../../proc/intrinsics/host.js"
import { sinceBootNs } from "../../core/control/boot-clock.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import { openFusedFirstChunk, streamFusedReplyFrames } from "./fused-read-file.js"
import type { VfsEngine } from "../engine.js"

import {
  type CanonicalOfd,
  FD_RIGHT_READ,
  FD_RIGHT_WRITE,
  FsContextTable,
  type EnterForkChildResult,
  type ProcessFdEntry,
  type ProcessFdTable,
} from "../kernel/index.js"
import { SharedSlotTableWriter, type PinWordRegistry } from "../kernel/slot-table.js"
import { DiagnosticBusy, FrameDelivery, type VfsOpenFile } from "../ofd.js"
import { type ContextKey, ROOT_CALLER, type CallerContext } from "../types.js"
import {
  DoorbellRecheck,
  ScratchByteBudget,
  callersEqual,
  cloneCaller,
  decodeWriteCount,
  idleLane,
  guestLane,
  type AttachLaneOptions,
  interruptRequest,
  isValidRequestIncarnation,
  resetLaneControlForAttach,
  registerLaneCancellation,
  snapshotArgs,
  type AttachedLaneState,
  type RecheckTimer,
  type RequestSnapshot,
} from "./dispatcher-state.js"
import { ExecutionActivity } from "./execution-activity.js"
import { createPhase2HostAdapter, dispatchPhase2Op } from "./kernel-ops-p2.js"
import { launchPipeMaps } from "./kernel-pipe-maps.js"
import { serveEndpointIo, type EndpointRelayServer } from "./kernel-ops-relay.js"
import { encodeSlotDescription } from "./slot-description.js"
import { dispatchPhase3Op } from "./kernel-ops-p3.js"
import { dispatchWasiOp } from "./kernel-ops-wasi.js"
import { WasiExtRegistry, dispatchWasiExtOp } from "./kernel-ops-wasi-ext.js"
import { dispatchEventOp, type EventOpsHost } from "./kernel-ops-events.js"
import {
  handleFlockOp,
  handleFtruncateOp,
  handleSeekOp,
  handleSyncOp,
  type FdOpsHost,
} from "./kernel-ops-fd.js"
import { VfsEventNotifyManager } from "./event-notify.js"
import { EpollRegistry, type EpollHostHooks } from "../kernel/epoll.js"
import type { SignalfdOwnerBridge } from "../kernel/signalfd.js"
import type { TimerfdClockHooks } from "../kernel/timerfd.js"
import {
  AuthorityOpcode,
  CloseFlag,
  DoorbellState,
  DupFlag,
  ERRNO_NONE,
  ERRNO_OWNER_LOST,
  EVENT_NOTIFY_SLOT_UNASSIGNED,
  eventNotifyCapacity,
  FRAME_LEN_NONE,
  FrameEof,
  LANE_PAYLOAD_BYTES,
  LaneCancel,
  LaneState,
  WriteFlag,
  MAX_FRAMED_WRITE_BYTES,
  MAX_FUSED_READ_BYTES,
  NAMESPACE_EPOCH_DISABLED,
  OWNER_EPOCH_NONE,
  ReplyFlagBit,
  VfsOpcode,
  WORD_ATTACH_GENERATION,
  WORD_CANCEL,
  WORD_DOORBELL_SEQ,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FRAME_EOF,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_GUEST_FRAME_SEQ,
  WORD_KICK_ARMED,
  WORD_NAMESPACE_EPOCH,
  WORD_OWNER_EPOCH,
  WORD_PIN_DESC_ID,
  WORD_REPLY_EPOCH,
  WORD_REPLY_FLAGS,
  WORD_REPLY_INCARNATION,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  WORD_STATE,
  WORD_WATCH_KICK_ARMED,
  compareAttachGeneration,
  storeI64,
  wakeLaneWaiters,
  wakeWatchWaiters,
  nativeLaneWordWait,
  type LaneView,
  type LaneWordWait,
} from "./lane-layout.js"
import type { LaneSupervisor } from "./supervisor.js"
import { OfdResourceKind } from "../kernel/ofd.js"
import type { EndpointRelease } from "../kernel/endpoint-holds.js"
import { ReleaseHandover, releasesSettled } from "./release-handover.js"
import { SharedMappingManager, type SharedMappingHost } from "../shared/mappings.js"
import type { LazyPathLookup } from "./kernel-lazy-paths.js"

export interface KernelDispatcherOptions {
  readonly maxFusedReadBytes?: number
  readonly maxFramedWriteBytes?: number
  readonly processTable?: FsContextTable
  readonly pinRegistry?: PinWordRegistry
  /** Use Atomics.waitAsync on WORD_DOORBELL_STATE for low-latency Worker wakeups (with MessagePort fallback). */
  readonly useWaitAsyncDoorbell?: boolean
  /** Repeats the recheck for lost waitAsync wakes; `null` disables it for tests. */
  readonly doorbellRecheck?: RecheckTimer | null
  /** Arms a waiter on `WORD_DOORBELL_STATE` while it is IDLE; native `Atomics.waitAsync` by default. */
  readonly doorbellWait?: LaneWordWait
  /** Called when a watch fires on a lane with `WORD_WATCH_KICK_ARMED` set (mixed-poll wake bridge). */
  readonly onWatchWake?: (laneId: number) => void
  /** The endpoint relay `ENDPOINT_IO` uses, loaded on first use; without it the opcode is refused. */
  readonly relayEndpoints?: () => Promise<EndpointRelayServer>
  /** Host bridge for acquiring and detaching guest shared `WebAssembly.Memory` for `MAP_SHARED`. */
  readonly sharedMappingHost?: SharedMappingHost
  /** Fixed event-notify table sized by the page declaration, allocated via `RuntimeReservations.buffer("control")`. */
  readonly eventNotify?: SharedArrayBuffer
  /** Optional injected clock/timer hooks for `timerfd` tests. */
  readonly timerfdClock?: TimerfdClockHooks
  /** Bridge committing `signalfd` mask updates and deletions in `ProcessOwner`. */
  readonly signalfdBridge?: SignalfdOwnerBridge
  /** External source hooks (`waffle-net`, `ProcessOwner`, `PipeRingRelay`, `TtyTable`) for `epoll`. */
  readonly epollHost?: EpollHostHooks
  /** Consumer callbacks for missing names and pending content. */
  readonly lazyPaths?: LazyPathLookup
}

/** No kernel record has this context, so a context exit never retires an authority lane. */
const AUTHORITY_CONTEXT = -1

/**
 * Event-driven kernel-side syscall dispatcher (Spec Section 10).
 * Binds each admitted lane to a kernel-owned process record (never trusting SAB identity),
 * validates request incarnations & frame sequences on every continuation, preserves single-syscall
 * read/write/append/O_SYNC semantics across frames, streams fused readFile from one pinned revision,
 * and wires termination + lane detachment into one fenced lifecycle.
 */
export class VfsKernelDispatcher {
  readonly processTable: FsContextTable
  readonly sharedMappings: SharedMappingManager
  readonly epoll: EpollRegistry
  private readonly deferredProducerRetire = new Set<ContextKey>()
  private readonly attached = new Map<number, AttachedLaneState>()
  /** Replacement attachments waiting for an earlier attachment's task on the same lane to settle. */
  private readonly pendingAttach = new Map<number, AttachedLaneState>()
  /** Settling barrier for retired in-flight tasks per lane id; joined by re-attach and detach. */
  private readonly retiring = new Map<number, Promise<void>>()
  private readonly handover = new ReleaseHandover()
  /** Requests still running on lanes a context's exit retired, by context; each leaves as it settles. */
  private readonly exitingTasks = new Map<ContextKey, Set<Promise<void>>>()
  /** Pin-word registrations kept alive across logical revocation until stop/quiescence/exit (I1). */
  private readonly retainedPins = new Map<
    number,
    {
      readonly contextKey: ContextKey
      readonly processGeneration: bigint
      readonly unsub: () => void
    }
  >()
  private readonly inFlightPromises = new Set<Promise<void>>()
  private readonly maxFusedReadBytes: number
  private readonly scratchBudget: ScratchByteBudget
  private readonly unsubNamespace: () => void
  private readonly unsubTerminate: () => void
  private readonly unsubLaneRelease: () => void
  private readonly unsubProcessExit: () => void
  private readonly wasiExt: WasiExtRegistry
  private readonly pinRegistry: PinWordRegistry | undefined
  private readonly useWaitAsyncDoorbell: boolean
  private readonly doorbellWait: LaneWordWait
  private readonly doorbellRecheck: DoorbellRecheck
  private readonly onWatchWake: ((laneId: number) => void) | undefined
  private readonly relayEndpoints: (() => Promise<EndpointRelayServer>) | undefined
  private readonly eventWaits: VfsEventNotifyManager
  private readonly eventOpsHost: EventOpsHost
  private readonly fdOpsHost: FdOpsHost
  private readonly lazyPaths: LazyPathLookup | undefined
  private closed = false
  private terminated: Promise<void> | undefined
  private admissionSealed = false

  constructor(
    private readonly engine: VfsEngine,
    private readonly supervisor: LaneSupervisor,
    options: KernelDispatcherOptions = {},
  ) {
    this.pinRegistry = options.pinRegistry
    this.onWatchWake = options.onWatchWake
    this.relayEndpoints = options.relayEndpoints
    this.eventWaits = new VfsEventNotifyManager(
      undefined,
      (laneId) => this.attached.get(laneId),
      this.onWatchWake,
      this.supervisor.maxLanes,
    )
    if (options.eventNotify) this.setEventNotify(options.eventNotify)
    this.lazyPaths = options.lazyPaths
    this.doorbellWait = options.doorbellWait ?? nativeLaneWordWait(null)
    this.doorbellRecheck = new DoorbellRecheck(
      () => this.recheckDoorbells(),
      options.doorbellRecheck,
    )
    this.wasiExt = new WasiExtRegistry((ctrl) => this.handleWatchNotify(ctrl))
    this.sharedMappings = new SharedMappingManager(engine, options.sharedMappingHost)
    this.processTable =
      options.processTable ??
      new FsContextTable(engine, this.pinRegistry ? { pinRegistry: this.pinRegistry } : undefined)
    this.epoll = new EpollRegistry(options.epollHost)
    this.eventOpsHost = {
      engine: this.engine,
      processTable: this.processTable,
      epoll: this.epoll,
      timerfdClock: options.timerfdClock,
      signalfdBridge: options.signalfdBridge,
      finishOk: (laneState, res, frameLen) => this.finishOk(laneState, res, frameLen ?? 0),
      enrollWait: (laneState, source, tokenId, waiters, slotWatch) =>
        this.eventWaits.enrollWait(laneState, source, tokenId, waiters, slotWatch),
      unwatchWait: (laneState, tokenId) => this.eventWaits.unwatchWait(laneState, tokenId),
    }
    this.fdOpsHost = {
      engine: this.engine,
      requireFds: (contextKey) => this.requireFds(contextKey),
      requireFdEntry: (laneState, fd, rights) => this.requireFdEntry(laneState, fd, rights),
      requireVfsEntry: (laneState, fd, rights) => this.requireVfsEntry(laneState, fd, rights),
      finishOk: (laneState, res, frameLen) => this.finishOk(laneState, res, frameLen),
    }
    this.useWaitAsyncDoorbell =
      Boolean(options.useWaitAsyncDoorbell) && atomicsWaitAsync !== undefined
    this.maxFusedReadBytes = Math.max(
      LANE_PAYLOAD_BYTES,
      options.maxFusedReadBytes ?? MAX_FUSED_READ_BYTES,
    )
    this.scratchBudget = new ScratchByteBudget(
      Math.max(LANE_PAYLOAD_BYTES, options.maxFramedWriteBytes ?? MAX_FRAMED_WRITE_BYTES),
    )
    this.unsubNamespace = this.engine.onNamespaceChange(() => {
      this.supervisor.bumpNamespaceEpoch()
    })
    this.unsubTerminate = this.supervisor.onTerminate(() => {
      // The supervisor cannot await cleanup. Explicit close joins the original result.
      void this.terminate().catch(() => {})
    })
    this.unsubLaneRelease = this.supervisor.onLaneReleased((laneId, clearPin) => {
      this.detachLane(laneId, { releasePin: clearPin })
    })
    this.unsubProcessExit = this.processTable.onProcessExit((contextKey, generation) => {
      this.wasiExt.closeProcessWatches(contextKey)
      this.releaseRetainedPinsForProcess(contextKey, generation)
      if (!this.deferredProducerRetire.has(contextKey)) {
        void this.sharedMappings.retireProducer(contextKey).catch(() => {})
      }
      const lanes = Array.from(this.attached.values()).concat(
        Array.from(this.pendingAttach.values()),
      )
      for (const state of lanes) {
        const matchesActive =
          state.activeContextKey === contextKey && state.processGeneration === generation
        const matchesBase =
          state.baseContextKey === contextKey && state.baseGeneration === generation
        if (!matchesActive && !matchesBase) continue
        this.retireLaneState(state, true, true)
        // An exited process keeps no lane registration: its budget slot returns at once.
        this.supervisor.releaseLane(state.view.laneId, { clearPin: true })
      }
    })
  }

  /**
   * Attach an admitted lane bound to a kernel-owned process incarnation and doorbell port.
   * Attaching a lane id again retires the previous attachment, interrupts and joins any
   * in-flight request on that lane, and only then activates the replacement and acknowledges
   * `WORD_ATTACH_GENERATION`. A lane carries one guest client at a time, and old and new
   * clients share its memory, so the previous client must be gone before re-attaching.
   */
  hasAttachedLaneForContext(contextKey: ContextKey): boolean {
    for (const state of this.attached.values()) {
      if (state.activeContextKey === contextKey || state.baseContextKey === contextKey) return true
    }
    for (const state of this.pendingAttach.values()) {
      if (state.activeContextKey === contextKey || state.baseContextKey === contextKey) return true
    }
    return false
  }

  private hasOtherLaneForContext(contextKey: ContextKey, laneId: number): boolean {
    for (const state of this.attached.values()) {
      if (state.activeContextKey === contextKey && state.view.laneId !== laneId && !state.detached)
        return true
    }
    for (const state of this.pendingAttach.values()) {
      if (state.activeContextKey === contextKey && state.view.laneId !== laneId) return true
    }
    return false
  }

  attachLane(view: LaneView, port: MessagePort, options: AttachLaneOptions = {}): void {
    void this.beginAttachLane(view, port, options)
  }

  /**
   * Attach `view`, retiring and joining any earlier attachment's in-flight request before
   * activating `port` and acknowledging `WORD_ATTACH_GENERATION`. Returns `false` if this
   * handoff was superseded, detached or closed before activation.
   */
  attachLaneSettled(
    view: LaneView,
    port: MessagePort,
    options: AttachLaneOptions = {},
  ): Promise<boolean> {
    return this.beginAttachLane(view, port, options)
  }

  private beginAttachLane(
    view: LaneView,
    port: MessagePort,
    options: AttachLaneOptions,
  ): Promise<boolean> {
    if (this.closed || this.terminated || this.supervisor.isTerminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher is closed")
    }
    const slotWriter = options.slotTable ? new SharedSlotTableWriter(options.slotTable) : undefined
    const caller = cloneCaller(options.caller ?? ROOT_CALLER)
    const comm =
      options.creator &&
      this.activity.inheritComm(
        options.creator,
        this.processTable.requireProcess(caller.contextKey),
      )
    const proc = this.ensureProcess(caller, view.laneId)
    if (slotWriter) proc.fds.attachSlotTable(slotWriter)
    const previous = this.attached.get(view.laneId)
    const pending = this.pendingAttach.get(view.laneId)
    const hadPrevious = previous !== undefined || pending !== undefined
    // The guest keeps the lane: retire only the old port, waiter and thread-cancel hook.
    if (previous) this.retireLaneState(previous, false, true)
    if (pending) this.retireLaneState(pending, false, true)
    this.releaseRetainedPin(view.laneId)
    const state = guestLane(view, port, proc, options, previous, pending)
    state.comm = comm
    const retiring = this.retiring.get(view.laneId)
    if (!retiring) {
      this.activateLane(state, hadPrevious || options.generation !== undefined)
      return Promise.resolve(true)
    }
    this.pendingAttach.set(view.laneId, state)
    return this.finishPendingAttach(state, retiring)
  }

  /** Recheck on detach so that a stale request cannot take a successor's publication table. */
  requireSleepLane(contextKey: ContextKey, laneId?: number): FsContext {
    const proc = this.processTable.requireProcess(contextKey)
    if (
      proc.staged ||
      !proc.fds.canSleep() ||
      this.wasiExt.hasProcessWatches(contextKey) ||
      this.sharedMappings.hasProducer(contextKey)
    ) {
      throw new VfsErrnoError(Errno.EAGAIN, "Context has resources that prevent sleep")
    }
    for (const state of this.attached.values()) {
      if (state.baseContextKey !== contextKey) continue
      if (laneId !== undefined && state.view.laneId !== laneId) break
      if (
        state.activeContextKey !== contextKey ||
        state.processGeneration !== proc.incarnation ||
        state.active ||
        this.hasOtherLaneForContext(contextKey, state.view.laneId)
      )
        break
      return proc
    }
    throw new VfsErrnoError(Errno.EAGAIN, "Sleep requires the sole idle process lane")
  }

  /** Wake binds a fresh lane to an existing incarnation, without creating or updating a caller. */
  attachWakeLaneSettled(
    view: LaneView,
    proc: FsContext,
    port: MessagePort,
    options: AttachLaneOptions,
  ): Promise<boolean> {
    const state = guestLane(view, port, proc, options)
    this.pendingAttach.set(view.laneId, state)
    return this.finishPendingAttach(state, this.retiring.get(view.laneId) ?? Promise.resolve())
  }

  private async finishPendingAttach(
    state: AttachedLaneState,
    retiring: Promise<void>,
  ): Promise<boolean> {
    await retiring
    if (state.detached || this.pendingAttach.get(state.view.laneId) !== state) return false
    this.pendingAttach.delete(state.view.laneId)
    if (!this.canAdmit(state)) {
      this.retireLaneState(state, true)
      return false
    }
    try {
      this.activateLane(state, true)
    } catch (err) {
      state.detached = true
      if (state.port) {
        state.port.onmessage = null
        state.port.close()
      }
      throw err
    }
    return true
  }

  private activateLane(state: AttachedLaneState, resetLane: boolean): void {
    const ctrl = state.view.ctrl
    if (resetLane) resetLaneControlForAttach(ctrl)
    const eventSlot =
      state.authority === undefined ? this.eventWaits.allocateSlot() : EVENT_NOTIFY_SLOT_UNASSIGNED
    let unsubPin: (() => void) | undefined
    try {
      if (state.authority === undefined && this.pinRegistry) {
        unsubPin = this.pinRegistry.register(state.view.laneId, ctrl, WORD_PIN_DESC_ID)
      }
      state.unsubCancel = registerLaneCancellation(this.processTable, state, state.activeContextKey)
    } catch (err) {
      unsubPin?.()
      this.eventWaits.returnSlot(eventSlot)
      throw err
    }
    state.eventNotifySlot = eventSlot
    state.unsubPin = unsubPin
    this.attached.set(state.view.laneId, state)
    if (state.port) {
      state.port.onmessage = () => {
        this.onDoorbell(state)
      }
    }
    let needsDrain = Atomics.load(ctrl, WORD_STATE) === LaneState.REQUEST_READY
    if (!needsDrain) {
      if (state.port) Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.ARMED)
      if (Atomics.load(ctrl, WORD_STATE) === LaneState.REQUEST_READY) {
        Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED)
        needsDrain = true
      } else if (this.waitsAsync(state) && !this.armWaitAsyncDoorbell(state)) {
        // A retired waiter or concurrent ring left the doorbell non-IDLE; drain it once.
        Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED)
        needsDrain = true
      }
    }
    if (
      state.attachGeneration !== 0 &&
      compareAttachGeneration(Atomics.load(ctrl, WORD_ATTACH_GENERATION), state.attachGeneration) <
        0
    ) {
      Atomics.store(ctrl, WORD_ATTACH_GENERATION, state.attachGeneration)
      wakeLaneWaiters(ctrl, state.park, state.port)
    }
    if (needsDrain) queueMicrotask(() => this.onDoorbell(state))
  }

  /**
   * Attach the process owner's authority lane. It is bound to no process and registers no
   * thread cancel; the page owns its lifecycle. It may make only the authority requests `serve`
   * answers, woken via its waitAsync doorbell and coalesced port kick.
   */
  attachAuthorityLane(view: LaneView, serve: AuthorityServer, port?: MessagePort): void {
    if (this.closed || this.terminated || this.supervisor.isTerminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher is closed")
    }
    if (!atomicsWaitAsync && !port) {
      throw new VfsErrnoError(Errno.ENOTSUP, "Atomics.waitAsync is missing")
    }
    const state = idleLane(view, port, serve, AUTHORITY_CONTEXT, -1n)
    state.stages = new StageCompletions(this.processTable, () =>
      wakeLaneWaiters(view.ctrl, undefined, port),
    )
    this.attached.set(view.laneId, state)
    if (port) {
      port.onmessage = () => {
        this.onDoorbell(state)
      }
    }
    this.startDoorbell(state)
  }

  /**
   * Validate single-threaded Phase 1 fork preconditions for `parentLaneId` before creating the
   * child context so a refusal leaves both process table and lane untouched (I7).
   */
  prepareForkEnter(parentLaneId: number): {
    readonly parentContextKey: ContextKey
    readonly parentIncarnation: bigint
  } {
    const state = this.attached.get(parentLaneId)
    if (!state || state.authority !== undefined || state.detached) {
      throw new VfsErrnoError(Errno.ESRCH, `Guest lane ${parentLaneId} is not active`)
    }
    if (state.active) {
      throw new VfsErrnoError(Errno.EBUSY, `Guest lane ${parentLaneId} has an active request`)
    }
    if (state.activeContextKey !== state.baseContextKey) {
      throw new VfsErrnoError(Errno.EAGAIN, `Guest lane ${parentLaneId} is already in child mode`)
    }
    let laneCount = 0
    for (const candidate of this.attached.values()) {
      if (
        candidate.authority === undefined &&
        !candidate.detached &&
        candidate.activeContextKey === state.activeContextKey
      ) {
        laneCount++
      }
    }
    if (laneCount > 1) {
      throw new VfsErrnoError(Errno.ENOSYS, "Phase 1 fork requires a single-threaded process")
    }
    return { parentContextKey: state.activeContextKey, parentIncarnation: state.processGeneration }
  }

  /** Bind `parentLaneId` onto a newly created Phase 1 fork child context (I7). */
  bindLaneToForkChild(parentLaneId: number, child: EnterForkChildResult): void {
    const state = this.attached.get(parentLaneId)
    if (!state || state.authority !== undefined || state.detached) {
      throw new VfsErrnoError(Errno.ESRCH, `Guest lane ${parentLaneId} is not active`)
    }
    const nextUnsub = registerLaneCancellation(this.processTable, state, child.childContextKey)
    state.unsubCancel?.()
    state.unsubCancel = nextUnsub
    state.activeContextKey = child.childContextKey
    state.processGeneration = child.childIncarnation
  }

  /**
   * Rebind any active guest lane currently bound to `childContextKey` back to its parent context.
   * Guarded strictly by `activeContextKey === childContextKey` so a detached or rebound lane is
   * never clobbered.
   */
  rebindLaneFromForkChild(childContextKey: ContextKey): void {
    for (const state of this.attached.values()) {
      if (
        state.authority !== undefined ||
        state.detached ||
        state.activeContextKey !== childContextKey
      ) {
        continue
      }
      state.unsubCancel?.()
      state.unsubCancel = undefined
      state.activeContextKey = state.baseContextKey
      state.processGeneration = state.baseGeneration
      if (this.processTable.isIncarnationAlive(state.baseContextKey, state.baseGeneration)) {
        state.unsubCancel = registerLaneCancellation(this.processTable, state, state.baseContextKey)
      }
    }
  }

  /**
   * A request published before the attach is served now; otherwise the doorbell is armed. An
   * arm that finds the doorbell already rung (a publication between the state read and the arm)
   * drains instead, as a re-arm does.
   */
  private startDoorbell(state: AttachedLaneState): void {
    const ctrl = state.view.ctrl
    if (state.port) Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.ARMED)
    const published = Atomics.load(ctrl, WORD_STATE) === LaneState.REQUEST_READY
    if (published || (this.waitsAsync(state) && !this.armWaitAsyncDoorbell(state))) {
      Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED)
      queueMicrotask(() => this.onDoorbell(state))
    }
  }

  private waitsAsync(state: AttachedLaneState): boolean {
    return (
      atomicsWaitAsync !== undefined && (state.authority !== undefined || this.useWaitAsyncDoorbell)
    )
  }

  get eventNotify(): SharedArrayBuffer {
    return this.eventWaits.sab
  }

  /** Bind the page-allocated event-notify table and align supervisor lane capacity before any guest lane attaches. */
  setEventNotify(sab: SharedArrayBuffer): void {
    const capacity = eventNotifyCapacity(sab)
    this.eventWaits.assertReplaceable()
    this.supervisor.setMaxLanes(capacity)
    this.eventWaits.setSab(sab)
  }

  /** Return the bounded `eventNotify` slot assigned to an active guest lane, if any. */
  eventNotifySlotOf(laneId: number): number | undefined {
    const slot = this.attached.get(laneId)?.eventNotifySlot
    if (slot === undefined || slot === EVENT_NOTIFY_SLOT_UNASSIGNED) return undefined
    return slot
  }

  private handleWatchNotify(ctrl: Int32Array): void {
    let matched: AttachedLaneState | undefined
    for (const candidate of this.attached.values()) {
      if (candidate.view.ctrl === ctrl) {
        matched = candidate
        break
      }
    }
    if (matched) this.eventWaits.bumpSlot(matched.eventNotifySlot)
    if (matched?.park) {
      Atomics.add(matched.park, 0, 1)
      Atomics.notify(matched.park, 0)
    }
    if (
      matched &&
      this.onWatchWake &&
      Atomics.compareExchange(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.ARMED, KickFlag.DISARMED) ===
        KickFlag.ARMED
    ) {
      this.onWatchWake(matched.view.laneId)
    }
  }

  /** Detach a single lane, retiring its port and waking any blocked guest waiter. */
  detachLane(laneId: number, options?: { readonly releasePin?: boolean }): void {
    const releasePin = options?.releasePin ?? true
    const state = this.attached.get(laneId)
    if (state) this.retireLaneState(state, true, releasePin)
    const pending = this.pendingAttach.get(laneId)
    if (pending) this.retireLaneState(pending, true, releasePin)
    if (releasePin) this.releaseRetainedPin(laneId)
  }

  /**
   * Release `laneId` and wait for every retired request on it, so an acknowledged detach
   * proves no earlier attachment can still write the lane or mutate kernel state.
   */
  async detachLaneSettled(
    laneId: number,
    options?: { readonly releasePin?: boolean },
  ): Promise<void> {
    const releasePin = options?.releasePin ?? true
    this.supervisor.releaseLane(laneId, { clearPin: releasePin })
    this.detachLane(laneId, { releasePin })
    const retiring = this.retiring.get(laneId)
    if (retiring) await retiring
  }

  /**
   * Wait for every request still running on a lane `context`'s exit retired. The exit interrupts
   * them, but one may still be writing its lane, so an exit acknowledgement waits for this.
   */
  async processExitSettled(contextKey: ContextKey): Promise<void> {
    const tasks = this.exitingTasks.get(contextKey)
    if (tasks) await Promise.allSettled(Array.from(tasks))
  }

  private joinOnExit(contextKey: ContextKey, task: Promise<void>): void {
    const tasks = this.exitingTasks.get(contextKey) ?? new Set<Promise<void>>()
    this.exitingTasks.set(contextKey, tasks)
    tasks.add(task)
    const settled = () => {
      tasks.delete(task)
      if (!tasks.size && this.exitingTasks.get(contextKey) === tasks)
        this.exitingTasks.delete(contextKey)
    }
    void task.then(settled, settled)
  }

  /** Shutdown: claim no new guest request. In-flight ones finish, so `drain` settles. */
  sealAdmission(): void {
    this.admissionSealed = true
  }

  /**
   * Shutdown: interrupt every admitted guest request, so one blocked on another lane (a
   * contended `flock`, a pipe read, a wait) unwinds with EINTR and `drain` settles. Lanes stay
   * attached until `close`.
   */
  interruptActiveRequests(): void {
    for (const state of Array.from(this.attached.values())) interruptRequest(state)
  }

  /** Wait until every admitted guest request, including ones admitted while waiting, settles. */
  async drain(): Promise<void> {
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightPromises))
    }
    // Shutdown must also join work that left its request to wait for a FIFO.
    if (!this.admissionSealed) return
    await Promise.all(Array.from(this.attached.values(), (lane) => lane.stages?.interruptPending()))
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      this.unsubNamespace()
      this.unsubTerminate()
      this.unsubLaneRelease()
      this.unsubProcessExit()
    }
    return this.terminate()
  }

  private terminate(): Promise<void> {
    this.terminated ??= this.exitAndDrain()
    return this.terminated
  }

  /** Defer `MAP_SHARED` copy-out on exit until `detachProducerMemory` runs after physical Worker stop. */
  deferProducerRetire(contextKey: ContextKey): void {
    this.deferredProducerRetire.add(contextKey)
  }

  /** Retire `contextKey`'s `MAP_SHARED` mappings and drop its `WebAssembly.Memory` reference. */
  async detachProducerMemory(contextKey: ContextKey): Promise<void> {
    this.deferredProducerRetire.delete(contextKey)
    await this.sharedMappings.retireProducer(contextKey)
  }

  private async exitAndDrain(): Promise<void> {
    // Wake guests and close descriptors first so parked PTY reads can finish.
    this.retireAllLanes(true)
    await this.wasiExt.closeAll().catch(() => {})
    await this.sharedMappings.disposeAll().catch(() => {})
    try {
      await this.processTable.exitAll()
    } finally {
      await this.drain()
    }
  }

  private trackRetiringTask(laneId: number, task: Promise<void>): void {
    const clear = () => {
      if (this.retiring.get(laneId) === settled) this.retiring.delete(laneId)
    }
    const settled: Promise<void> = task.then(clear, clear)
    this.retiring.set(laneId, settled)
  }

  private retireAllLanes(wakeGuest: boolean): void {
    for (const state of Array.from(this.attached.values())) {
      this.retireLaneState(state, wakeGuest, true)
    }
    for (const state of Array.from(this.pendingAttach.values())) {
      this.retireLaneState(state, wakeGuest, true)
    }
    for (const laneId of Array.from(this.retainedPins.keys())) {
      this.releaseRetainedPin(laneId)
    }
  }

  private releaseRetainedPin(laneId: number): void {
    const entry = this.retainedPins.get(laneId)
    if (!entry) return
    this.retainedPins.delete(laneId)
    entry.unsub()
  }

  private releaseRetainedPinsForProcess(contextKey: ContextKey, processGeneration: bigint): void {
    for (const [laneId, entry] of Array.from(this.retainedPins.entries())) {
      if (entry.contextKey !== contextKey || entry.processGeneration !== processGeneration) continue
      this.retainedPins.delete(laneId)
      entry.unsub()
    }
  }

  private retireLaneState(state: AttachedLaneState, wakeGuest: boolean, releasePin = true): void {
    // However the lane left, its context's exit, lane re-attach and detach wait for its active request.
    if (state.activeTask) {
      this.joinOnExit(state.activeContextKey, state.activeTask)
      if (state.baseContextKey !== state.activeContextKey)
        this.joinOnExit(state.baseContextKey, state.activeTask)
      this.trackRetiringTask(state.view.laneId, state.activeTask)
    }
    state.detached = true
    state.sentPipeMaps.clear()
    state.downloads.close()
    this.eventWaits.retireLane(state, wakeGuest)
    if (!state.active) state.descriptors.release()
    state.stages?.close()
    if (this.attached.get(state.view.laneId) === state) this.attached.delete(state.view.laneId)
    if (this.attached.size === 0) this.doorbellRecheck.stop()
    if (this.pendingAttach.get(state.view.laneId) === state) {
      this.pendingAttach.delete(state.view.laneId)
    }
    if (state.unsubPin) {
      const unsubPin = state.unsubPin
      state.unsubPin = undefined
      if (releasePin) {
        unsubPin()
      } else {
        this.retainedPins.set(state.view.laneId, {
          contextKey: state.activeContextKey,
          processGeneration: state.processGeneration,
          unsub: unsubPin,
        })
      }
    }
    state.unsubCancel?.()
    state.unsubCancel = undefined
    interruptRequest(state)
    const ctrl = state.view.ctrl
    Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED)
    if (state.doorbellWait) {
      Atomics.store(ctrl, WORD_DOORBELL_STATE, DoorbellState.SCHEDULED)
      Atomics.notify(ctrl, WORD_DOORBELL_STATE, 1)
    }
    if (state.port) state.port.onmessage = null
    // A detach or a re-attach both end this attachment, whose client never collects its last
    // reply again: take back the releases it did not claim.
    this.handover.reclaim(state.view.laneId)
    if (wakeGuest) {
      Atomics.store(ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED)
      Atomics.store(ctrl, WORD_OWNER_EPOCH, OWNER_EPOCH_NONE)
      Atomics.store(ctrl, WORD_ERRNO, ERRNO_OWNER_LOST)
      Atomics.store(ctrl, WORD_STATE, LaneState.OWNER_LOST)
      wakeLaneWaiters(ctrl, state.park, state.port)
      wakeWatchWaiters(ctrl, state.park)
      if (
        this.onWatchWake &&
        Atomics.compareExchange(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.ARMED, KickFlag.DISARMED) ===
          KickFlag.ARMED
      ) {
        this.onWatchWake(state.view.laneId)
      }
    }
    state.port?.close()
  }

  readonly activity = new ExecutionActivity(
    this.attached,
    (lane) =>
      !lane.authority &&
      this.canAdmit(lane) &&
      this.processTable.isIncarnationAlive(lane.baseContextKey, lane.baseGeneration),
  )

  private canAdmit(state: AttachedLaneState): boolean {
    return (
      !this.closed &&
      !this.terminated &&
      !this.supervisor.isTerminated &&
      !state.detached &&
      (state.authority !== undefined ||
        this.processTable.isIncarnationAlive(state.activeContextKey, state.processGeneration))
    )
  }

  private onDoorbell(state: AttachedLaneState): void {
    if (!this.canAdmit(state)) return
    const ctrl = state.view.ctrl
    while (true) {
      Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED)
      Atomics.store(ctrl, WORD_DOORBELL_STATE, DoorbellState.DRAINING)
      const seqBefore = Atomics.load(ctrl, WORD_DOORBELL_SEQ)
      this.serviceLaneWake(state)
      const prev = Atomics.compareExchange(
        ctrl,
        WORD_DOORBELL_STATE,
        DoorbellState.DRAINING,
        DoorbellState.IDLE,
      )
      if (prev !== DoorbellState.DRAINING) continue
      if (this.laneNeedsAnotherPass(state)) continue
      if (state.port) {
        Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.ARMED)
        if (
          Atomics.load(ctrl, WORD_DOORBELL_SEQ) !== seqBefore ||
          Atomics.load(ctrl, WORD_DOORBELL_STATE) !== DoorbellState.IDLE ||
          this.laneNeedsAnotherPass(state)
        ) {
          Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED)
          continue
        }
      }
      if (this.waitsAsync(state) && !this.armWaitAsyncDoorbell(state)) {
        Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED)
        continue
      }
      return
    }
  }

  /**
   * Arms one waiter on IDLE; returns false if the doorbell already changed. Coalesced port kicks
   * (`WORD_KICK_ARMED`) usually carry the wakeup when WebKit drops a waitAsync notification; the
   * recheck replaces the lost wait, and serves the lane if the kick was lost too.
   */
  private armWaitAsyncDoorbell(state: AttachedLaneState): boolean {
    if (state.doorbellWait || !this.canAdmit(state)) return true
    const res = this.doorbellWait(state.view.ctrl, WORD_DOORBELL_STATE, DoorbellState.IDLE)
    if (!res.async) return false
    const wait = res.value
    state.doorbellWait = wait
    this.doorbellRecheck.start()
    void wait.then(() => {
      // A recheck gave up on this wait and armed another.
      if (state.doorbellWait !== wait) return
      state.doorbellWait = undefined
      if (!state.detached) this.onDoorbell(state)
    })
    return true
  }

  /**
   * Gives every lane a new wait and serves what it finds. A lost wait looks the same as an idle
   * one, so none is kept. The notify takes the old waiter off the word if it is still there, or it
   * would use up the next request's wake.
   */
  private recheckDoorbells(): void {
    for (const state of this.attached.values()) {
      if (!state.doorbellWait) continue
      state.doorbellWait = undefined
      Atomics.notify(state.view.ctrl, WORD_DOORBELL_STATE)
      this.onDoorbell(state)
    }
  }

  private laneNeedsAnotherPass(state: AttachedLaneState): boolean {
    if (!this.canAdmit(state)) return false
    const ctrl = state.view.ctrl
    const laneState = Atomics.load(ctrl, WORD_STATE)
    const cancelPending = Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE
    if (!state.active && !this.admissionSealed && laneState === LaneState.REQUEST_READY) {
      return true
    }
    if (
      state.frameWaiter !== undefined &&
      (laneState === state.frameExpectedState ||
        laneState === LaneState.OWNER_LOST ||
        cancelPending)
    ) {
      return true
    }
    return (
      state.cancelController !== undefined &&
      cancelPending &&
      !state.cancelController.signal.aborted
    )
  }

  private serviceLaneWake(state: AttachedLaneState): void {
    const ctrl = state.view.ctrl
    const cancelRequested = Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE
    if (cancelRequested && state.cancelController) {
      state.cancelController.abort()
    }
    if (state.frameWaiter) {
      const st = Atomics.load(ctrl, WORD_STATE)
      if (cancelRequested || st === state.frameExpectedState || st === LaneState.OWNER_LOST) {
        const wake = state.frameWaiter
        state.frameWaiter = undefined
        wake()
      }
      return
    }
    if (state.active || this.admissionSealed) return
    const claimed = Atomics.compareExchange(
      ctrl,
      WORD_STATE,
      LaneState.REQUEST_READY,
      LaneState.IN_PROGRESS,
    )
    state.descriptors.collect()
    if (claimed !== LaneState.REQUEST_READY) return
    // The lane ran the releases it claimed from its last reply before it published this request;
    // any it declined are the kernel's.
    this.handover.reclaim(state.view.laneId)
    state.active = true
    const task = this.runRequest(state)
    state.activeTask = task
    this.inFlightPromises.add(task)
    void task.finally(() => {
      this.inFlightPromises.delete(task)
      if (state.activeTask === task) state.activeTask = undefined
    })
  }

  private async runRequest(state: AttachedLaneState): Promise<void> {
    const ctrl = state.view.ctrl
    try {
      const caller = state.authority
        ? ROOT_CALLER
        : this.getProcessCaller(state.activeContextKey, state.processGeneration)
      const req = snapshotArgs(state.view, caller)
      state.activeIncarnation = req.incarnation
      if (!isValidRequestIncarnation(state, req.incarnation)) {
        this.finishError(state, Errno.EINVAL)
        return
      }
      state.lastIncarnation = req.incarnation
      const ac = new AbortController()
      state.cancelController = ac
      if (Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE) ac.abort()
      try {
        const canWait = req.opcode === VfsOpcode.OPENAT || req.opcode === VfsOpcode.TRUNCATE_AT
        await this.dispatchOp(state, canWait ? state.downloads.resume(req) : req, ac.signal)
      } finally {
        releaseMutationAuthority(caller)
      }
    } catch (err) {
      // A lost owner answers no request again: the guest sees the lane retired, as it would once
      // the page stops admitting, and never an errno a retry could get past.
      if (this.canAdmit(state) && !(err instanceof VfsOwnerLostError)) {
        if (err instanceof DiagnosticBusy) {
          this.finishError(state, Errno.EAGAIN, ReplyFlagBit.WRITE_REFUSED)
          return
        }
        const errno = isVfsErrnoError(err) ? err.errno : Errno.EIO
        const held = state.downloads.withdraw(state, err)
        this.finishError(
          state,
          errno,
          held ? ReplyFlagBit.DOWNLOAD : 0,
          held ? state.activeIncarnation : 0,
        )
      } else if (!state.detached) {
        this.retireLaneState(state, true)
      }
    } finally {
      state.downloads.endRequest()
      this.cleanupAfterRequest(state)
    }
  }

  private cleanupAfterRequest(state: AttachedLaneState): void {
    state.cancelController = undefined
    state.frameWaiter = undefined
    state.active = false
    if (state.detached) state.descriptors.release()
    else state.descriptors.collect()
    if (!this.canAdmit(state)) return
    if (Atomics.load(state.view.ctrl, WORD_STATE) === LaneState.REQUEST_READY) {
      queueMicrotask(() => this.onDoorbell(state))
    }
  }

  private async dispatchOp(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    if (state.authority) {
      return dispatchAuthorityFrame(state, req, (res, bytes, flags) =>
        this.finishOk(state, res, bytes, flags),
      )
    }
    if (req.opcode >= AuthorityOpcode.SPAWN_FDS) {
      throw new VfsErrnoError(Errno.EBADF, "Only an authority lane may run authority opcodes")
    }
    if (req.grantRequirements.length > 0) {
      const proc = this.processTable.requireProcess(state.activeContextKey)
      state.descriptors.authorize(proc, req.grantRequirements)
      if (
        req.opcode !== VfsOpcode.STAT_AT &&
        req.opcode !== VfsOpcode.OPENAT &&
        req.opcode !== VfsOpcode.FSTAT
      )
        bindMutationAuthority(req.caller, () =>
          state.descriptors.authorize(proc, req.grantRequirements),
        )
    }
    switch (req.opcode) {
      case VfsOpcode.DROP_DOWNLOAD:
        state.downloads.drop(Number(req.arg0))
        this.finishOk(state, 0n, 0)
        return
      case VfsOpcode.BOOT_CLOCK:
        this.finishOk(state, sinceBootNs(), 0)
        return
      case VfsOpcode.CLOSE:
        return this.handleClose(state, req, signal)
      case VfsOpcode.DUP:
        return this.handleDup(state, req)
      // I/O binds its slot at entry, as `fdget` does: a sibling that closes and reuses the number
      // while the operation runs leaves it on the file it started with.
      case VfsOpcode.READ:
      case VfsOpcode.PREAD:
        return this.handleRead(state, req, signal, this.requireIoEntry(state, req, FD_RIGHT_READ))
      case VfsOpcode.WRITE:
      case VfsOpcode.PWRITE:
      case VfsOpcode.APPEND_FD:
        return this.handleWrite(state, req, signal, this.requireIoEntry(state, req, FD_RIGHT_WRITE))
      case VfsOpcode.SEEK:
        return handleSeekOp(this.fdOpsHost, state, req)
      case VfsOpcode.FTRUNCATE:
        return handleFtruncateOp(this.fdOpsHost, state, req)
      case VfsOpcode.SYNC:
        return handleSyncOp(this.fdOpsHost, state, req)
      case VfsOpcode.FLOCK:
        return handleFlockOp(this.fdOpsHost, state, req, signal)
      case VfsOpcode.READ_FILE_FUSED:
        return this.handleReadFileFused(state, req, signal)
      case VfsOpcode.ENDPOINT_IO: {
        const proc = this.processTable.requireProcess(state.activeContextKey)
        const reply = await serveEndpointIo(proc, this.relayEndpoints, req, state)
        this.finishOk(state, reply.res, reply.replyBytes, reply.replyFlags)
        return
      }
      default: {
        const host = createPhase2HostAdapter(
          state.view,
          this.engine,
          this.processTable,
          () => this.canAdmit(state),
          (res, len, replyFlags, replyEpoch) =>
            this.finishOk(state, res, len, replyFlags, replyEpoch),
          (res, len, releases) => this.finishReleasing(state, res, len, releases),
          (errno, replyFlags, replyEpoch) => this.finishError(state, errno, replyFlags, replyEpoch),
          () => this.supervisor.currentNamespaceEpoch,
          () => this.supervisor.bumpNamespaceEpoch(),
          state.descriptors,
          this.relayEndpoints,
          this.sharedMappings,
          this.lazyPaths,
          state.downloads,
        )
        const handled =
          (await dispatchEventOp(this.eventOpsHost, state, req)) ||
          (await dispatchPhase2Op(host, state.activeContextKey, req, signal)) ||
          (await dispatchPhase3Op(host, state.activeContextKey, req, signal)) ||
          (await dispatchWasiOp(host, state.activeContextKey, req, signal)) ||
          (await dispatchWasiExtOp(
            host,
            this.wasiExt,
            state.view.ctrl,
            state.activeContextKey,
            req,
          ))
        if (!handled) {
          throw new VfsErrnoError(Errno.ENOTSUP, `Unknown VFS opcode ${req.opcode}`)
        }
      }
    }
  }

  private async handleClose(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const fd = Number(req.arg0)
    const expectedIncarnation = req.arg1 !== 0n ? Number(req.arg1) : undefined
    const proc = this.processTable.requireProcess(state.activeContextKey)
    const { lane, started } = proc.fds.releasing((req.flags & CloseFlag.HELD) !== 0, () =>
      proc.fds.close(fd, expectedIncarnation),
    )
    if (started.length > 0) await releasesSettled(started, signal)
    this.finishReleasing(state, 0n, 0, lane ? [lane] : [])
  }

  /** Resolve the final staged slots while the page still owns the unposted doorbell. */
  async initialPipeMaps(laneId: number, contextKey: ContextKey) {
    const state = this.attached.get(laneId)
    if (!state || state.activeContextKey !== contextKey || state.rootPid === undefined) return
    const proc = this.processTable.requireProcess(contextKey)
    return launchPipeMaps(state, proc, this.relayEndpoints)
  }

  private async handleDup(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const proc = this.processTable.requireProcess(state.activeContextKey)
    const cloexec = (req.flags & DupFlag.CLOEXEC) !== 0
    const hasAttenuate = (req.flags & DupFlag.ATTENUATE) !== 0
    const hasMinimum = (req.flags & DupFlag.MINIMUM) !== 0
    const expectedSrcIncarnation = req.arg1 !== 0n ? Number(req.arg1) : undefined
    const attenuateWasiBase = hasAttenuate ? req.arg2 : undefined
    const newFd = proc.fds.dup(
      Number(BigInt.asUintN(32, req.arg0)),
      {
        minFd: hasMinimum ? Number(BigInt.asUintN(32, req.arg0 >> 32n)) : undefined,
        cloexec,
        expectedSrcIncarnation,
        attenuateWasiBase,
      },
      state.descriptors,
    )
    state.descriptors.opened(newFd)
    // The reply carries the new slot's exact grant, so the guest binds it without a second call.
    this.finishOk(
      state,
      BigInt(newFd),
      encodeSlotDescription(proc.fds.describe(newFd), state.view.payload),
    )
  }

  /**
   * Pin the description through the last reply. The open file owns cursor serialization
   * and selects live ranges or a fixed revision or render for the transfer.
   */
  private async handleRead(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
    entry: ProcessFdEntry,
  ): Promise<void> {
    const totalRequested = Number(req.arg2)
    if (!Number.isSafeInteger(totalRequested) || totalRequested < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid read byte count")
    }
    if (totalRequested === 0) {
      this.finishOk(state, 0n, 0)
      return
    }
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "Read interrupted before admission")

    const ofd = entry.ofd
    if (ofd.resource.kind !== OfdResourceKind.VFS) {
      if (req.opcode === VfsOpcode.PREAD) {
        throw new VfsErrnoError(Errno.EINVAL, "pread is not supported on stream descriptors")
      }
      if (this.canAdmit(state)) this.finishOk(state, 0n, 0)
      return
    }

    ofd.pinIo()
    try {
      const file = ofd.resource.file
      let frameSeq = 1
      let totalSent = 0
      let finished = false
      const isPread = req.opcode === VfsOpcode.PREAD
      const onChunk = async (chunk: Uint8Array, isFinal: boolean): Promise<FrameDelivery> => {
        if (!this.canAdmit(state)) return FrameDelivery.REJECTED
        state.view.payload.set(chunk, 0)
        if (isFinal) {
          const total = totalSent + chunk.byteLength
          if (!this.finishOk(state, BigInt(total), chunk.byteLength)) return FrameDelivery.REJECTED
          totalSent = total
          finished = true
          return FrameDelivery.COMPLETED
        }
        const outcome = await this.sendFrameToGuest(
          state,
          frameSeq++,
          chunk.byteLength,
          false,
          signal,
        )
        if (outcome !== FrameDelivery.REJECTED) totalSent += chunk.byteLength
        return outcome
      }

      try {
        await file.readFramed(
          totalRequested,
          LANE_PAYLOAD_BYTES,
          onChunk,
          isPread
            ? { offset: req.arg1, nonBlock: ofd.nonBlock, signal }
            : { nonBlock: ofd.nonBlock, signal },
        )
      } catch (err) {
        if (totalSent > 0 && !finished) {
          this.finishOk(state, BigInt(totalSent), 0)
          return
        }
        throw err
      }
      if (totalSent === 0 && !finished && signal.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Read cancelled before any bytes accepted")
      }
      if (!finished && this.canAdmit(state)) {
        this.finishOk(state, BigInt(totalSent), 0)
      }
    } finally {
      await ofd.unpinIo()
    }
  }

  /**
   * Multi-frame regular write / pwrite (Spec §10.2–§10.3):
   * - Synchronously snapshots frame 1 directly into one reserved scratch buffer before any `await`,
   *   and copies continuation frames directly into the destination slice (zero duplicate 64 KiB
   *   copies, so a full 4 MiB write fits cleanly inside the 4 MiB budget and publishes ONCE!).
   * - Enters `file.writeFramed(...)` BEFORE pulling continuation frames so the OFD in-flight pin
   *   preserves accepted prefixes even if another lane closes the FD mid-write, while PTY/device
   *   writes stay on their direct streaming paths.
   */
  private createWriteFramePuller(
    state: AttachedLaneState,
    firstSlice: Uint8Array,
    fallbackScratch: Uint8Array,
    totalExpected: number,
    signal: AbortSignal,
  ): {
    readonly pull: (dst?: Uint8Array) => Promise<Uint8Array | undefined>
    readonly acceptedCount: () => number
  } {
    let remaining = totalExpected
    let firstChunk: Uint8Array | undefined = firstSlice
    let frameSeq = 2
    let acceptedFrames = 0

    const pull = async (dst?: Uint8Array): Promise<Uint8Array | undefined> => {
      if (firstChunk !== undefined) {
        const chunk = firstChunk
        firstChunk = undefined
        // Only a declared empty write can deliver an empty first frame.
        if (signal.aborted || (remaining > 0 && chunk.byteLength === 0)) return undefined
        remaining -= chunk.byteLength
        acceptedFrames++
        return chunk
      }
      if (remaining <= 0 || signal.aborted) return undefined
      const target = dst && dst.byteLength > 0 ? dst : fallbackScratch
      const next = await this.requestNextFrameFromGuest(state, frameSeq++, signal, target)
      if (!next || next.byteLength === 0) return undefined
      const take = Math.min(next.byteLength, remaining)
      remaining -= take
      acceptedFrames++
      return take === next.byteLength ? next : next.subarray(0, take)
    }

    return { pull, acceptedCount: () => acceptedFrames }
  }

  private async handleWrite(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
    entry: ProcessFdEntry,
  ): Promise<void> {
    const ofd = entry.ofd
    const diagnostic = req.opcode === VfsOpcode.WRITE && req.flags === WriteFlag.DIAGNOSTIC
    if (diagnostic) requireDiagnosticWrite(req, ofd.resource.kind === OfdResourceKind.VFS)
    const totalExpected = decodeWriteCount(req, ofd.resource)
    if (totalExpected === undefined) {
      this.finishOk(state, 0n, 0)
      return
    }
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "Write interrupted before admission")

    if (ofd.resource.kind !== OfdResourceKind.VFS) {
      if (req.opcode === VfsOpcode.PWRITE) {
        throw new VfsErrnoError(Errno.EINVAL, "pwrite is not supported on stream descriptors")
      }
      if (this.canAdmit(state)) this.finishOk(state, 0n, 0)
      return
    }

    ofd.pinIo()
    try {
      await this.writeVfsOfd(
        state,
        req,
        ofd.resource.file,
        ofd.nonBlock,
        totalExpected,
        signal,
        diagnostic,
      )
    } finally {
      await ofd.unpinIo()
    }
  }

  private async writeVfsOfd(
    state: AttachedLaneState,
    req: RequestSnapshot,
    file: VfsOpenFile,
    nonBlock: boolean,
    totalExpected: number,
    signal: AbortSignal,
    diagnostic: boolean,
  ): Promise<void> {
    const isPwrite = req.opcode === VfsOpcode.PWRITE
    const append = req.opcode === VfsOpcode.APPEND_FD
    if (append && totalExpected === 0) {
      this.finishAppend(state, 0, (await file.stat()).size)
      return
    }
    const canStage = totalExpected <= this.scratchBudget.available()
    if (diagnostic && !canStage) throw new DiagnosticBusy()
    const scratchCharge = canStage ? totalExpected : Math.min(totalExpected, LANE_PAYLOAD_BYTES)

    this.scratchBudget.reserve(scratchCharge)
    try {
      const buf = new Uint8Array(scratchCharge)
      const firstLen = Math.min(totalExpected, req.frameLen, buf.byteLength)
      if (firstLen > 0) buf.set(state.view.payload.subarray(0, firstLen), 0)
      const puller = this.createWriteFramePuller(
        state,
        buf.subarray(0, firstLen),
        buf,
        totalExpected,
        signal,
      )
      let end = 0n
      const writeOpts = {
        writer: file.control ? { ...req.caller, signal } : req.caller,
        ...(isPwrite ? { offset: req.arg1 } : {}),
        ...(canStage ? { stageBuffer: buf } : {}),
        ...(diagnostic ? { diagnostic: true } : {}),
        // O_APPEND-style append: EOF placement and the resulting offset chosen under one lock.
        ...(append ? { append, placed: (offset: bigint) => (end = offset) } : {}),
        nonBlock,
        signal,
      }
      const written = await file.writeFramed(puller.pull, writeOpts)
      if (written === 0 && puller.acceptedCount() === 0 && signal.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Write cancelled before accepting any bytes")
      }
      if (append) this.finishAppend(state, written, end)
      else if (this.canAdmit(state)) this.finishOk(state, BigInt(written), 0)
    } finally {
      this.scratchBudget.release(scratchCharge)
    }
  }

  /** Reply to an append with its byte count and the end offset in the first 8 payload bytes. */
  private finishAppend(state: AttachedLaneState, written: number, end: bigint): void {
    if (!this.canAdmit(state)) return
    new DataView(state.view.payload.buffer, state.view.payload.byteOffset, 8).setBigUint64(
      0,
      end,
      true,
    )
    this.finishOk(state, BigInt(written), 8)
  }

  /**
   * Explicit fused readFile RPC (Spec §10.2 & frozen Phase 0 decision):
   * Validates explicit bounded `maxBytes` against transport ceiling and streams header + chunks
   * directly from ONE pinned revision into the 64 KiB lane payload (zero whole-file buffers).
   */
  private async handleReadFileFused(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted")
    const maxBytes = Number(req.arg0)
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Fused readFile requires positive maxBytes")
    }
    if (maxBytes > this.maxFusedReadBytes) {
      throw new VfsErrnoError(
        Errno.ERANGE,
        `Fused readFile maxBytes (${maxBytes}) exceeds ceiling (${this.maxFusedReadBytes})`,
      )
    }

    // Account for BOTH the <= 64 KiB fallback snapshot AND the <= 64 KiB reply scratch buffer!
    const scratchCharge = 2 * Math.min(maxBytes, LANE_PAYLOAD_BYTES)
    this.scratchBudget.reserve(scratchCharge)
    try {
      const open = () =>
        this.processTable.withCwdRef(state.activeContextKey, (cwd) =>
          withPendingContent(this.engine, this.lazyPaths, signal, Errno.EINTR, () =>
            this.engine.openFusedReadStream(req.payload, maxBytes, { ...req.caller, signal }, cwd),
          ),
        )
      const opening = await openFusedFirstChunk(open)
      try {
        await streamFusedReplyFrames(
          {
            canAdmit: (s) => this.canAdmit(s),
            finishOk: (s, res, len) => this.finishOk(s, res, len),
            sendFrame: (s, seq, len, sig) => this.sendFrameToGuest(s, seq, len, false, sig),
          },
          state,
          opening,
          signal,
        )
      } finally {
        await opening.stream.close()
      }
    } finally {
      this.scratchBudget.release(scratchCharge)
    }
  }

  private async sendFrameToGuest(
    state: AttachedLaneState,
    frameSeq: number,
    frameLen: number,
    eof: boolean,
    signal?: AbortSignal,
  ): Promise<FrameDelivery> {
    if (!this.canAdmit(state)) return FrameDelivery.REJECTED
    const ctrl = state.view.ctrl
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, state.activeIncarnation)
    Atomics.store(ctrl, WORD_FRAME_SEQ, frameSeq)
    Atomics.store(ctrl, WORD_FRAME_LEN, frameLen)
    Atomics.store(ctrl, WORD_FRAME_EOF, eof ? FrameEof.END : FrameEof.MORE)
    Atomics.store(ctrl, WORD_STATE, LaneState.FRAME_TO_GUEST)
    wakeLaneWaiters(ctrl, state.park, state.port)
    await this.waitForLaneTransition(state, LaneState.IN_PROGRESS, signal)
    if (!this.canAdmit(state) || Atomics.load(ctrl, WORD_OWNER_EPOCH) === OWNER_EPOCH_NONE)
      return FrameDelivery.REJECTED
    const cancelled =
      Boolean(signal?.aborted) || Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE
    if (cancelled) {
      state.cancelController?.abort()
      // Mutually exclusive arbitration against guest's ackReadFrame CAS(FRAME_TO_GUEST -> IN_PROGRESS):
      // If kernel wins CAS, guest never accepted this frame -> retracted (0 bytes counted).
      // If guest already moved state to IN_PROGRESS, the guest accepted this last frame.
      const prev = Atomics.compareExchange(
        ctrl,
        WORD_STATE,
        LaneState.FRAME_TO_GUEST,
        LaneState.IN_PROGRESS,
      )
      if (prev === LaneState.FRAME_TO_GUEST || prev === LaneState.OWNER_LOST)
        return FrameDelivery.REJECTED
      this.assertGuestContinuationMatch(state, frameSeq)
      return FrameDelivery.COMPLETED
    }
    this.assertGuestContinuationMatch(state, frameSeq)
    return FrameDelivery.ACCEPTED
  }

  private async requestNextFrameFromGuest(
    state: AttachedLaneState,
    frameSeq: number,
    signal: AbortSignal,
    dst: Uint8Array,
  ): Promise<Uint8Array | undefined> {
    if (!this.canAdmit(state) || signal.aborted) return undefined
    const ctrl = state.view.ctrl
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, state.activeIncarnation)
    Atomics.store(ctrl, WORD_FRAME_SEQ, frameSeq)
    Atomics.store(ctrl, WORD_FRAME_LEN, FRAME_LEN_NONE)
    Atomics.store(ctrl, WORD_STATE, LaneState.FRAME_TO_GUEST)
    wakeLaneWaiters(ctrl, state.park, state.port)
    await this.waitForLaneTransition(state, LaneState.FRAME_FROM_GUEST, signal)
    if (!this.canAdmit(state) || Atomics.load(ctrl, WORD_OWNER_EPOCH) === OWNER_EPOCH_NONE)
      return undefined
    // Mutually exclusive cancellation arbitration against guest's CAS(FRAME_TO_GUEST -> FRAME_FROM_GUEST):
    if (signal.aborted || Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE) {
      state.cancelController?.abort()
      const prev = Atomics.compareExchange(
        ctrl,
        WORD_STATE,
        LaneState.FRAME_TO_GUEST,
        LaneState.IN_PROGRESS,
      )
      // Whether kernel won CAS (guest hasn't posted frame yet) or guest already posted frame,
      // do not accept further frames once cancelled; guest CAS cannot overwrite terminal DONE!
      if (prev === LaneState.FRAME_TO_GUEST || prev === LaneState.FRAME_FROM_GUEST) {
        Atomics.store(ctrl, WORD_STATE, LaneState.IN_PROGRESS)
      }
      return undefined
    }
    this.assertGuestContinuationMatch(state, frameSeq)
    const len = Math.max(
      0,
      Math.min(LANE_PAYLOAD_BYTES, dst.byteLength, Atomics.load(ctrl, WORD_FRAME_LEN)),
    )
    if (len > 0) dst.set(state.view.payload.subarray(0, len), 0)
    Atomics.store(ctrl, WORD_STATE, LaneState.IN_PROGRESS)
    return dst.subarray(0, len)
  }

  private waitForLaneTransition(
    state: AttachedLaneState,
    expectedState: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const ctrl = state.view.ctrl
    return new Promise<void>((resolve) => {
      state.frameExpectedState = expectedState
      state.frameWaiter = resolve
      const cur = Atomics.load(ctrl, WORD_STATE)
      if (
        cur === expectedState ||
        cur === LaneState.OWNER_LOST ||
        !this.canAdmit(state) ||
        signal?.aborted
      ) {
        state.frameWaiter = undefined
        resolve()
      }
    })
  }

  private assertGuestContinuationMatch(state: AttachedLaneState, expectedFrameSeq: number): void {
    const ctrl = state.view.ctrl
    const reqInc = Atomics.load(ctrl, WORD_REQUEST_INCARNATION)
    const guestSeq = Atomics.load(ctrl, WORD_GUEST_FRAME_SEQ)
    if (reqInc !== state.activeIncarnation || guestSeq !== expectedFrameSeq) {
      throw new VfsErrnoError(Errno.EINVAL, "Guest continuation incarnation or sequence mismatch")
    }
  }

  private finishOk(
    state: AttachedLaneState,
    resultVal: bigint,
    frameLen: number,
    replyFlags = 0,
    replyEpoch = 0,
  ): boolean {
    if (!this.canAdmit(state)) return false
    const ctrl = state.view.ctrl
    const inc = state.activeIncarnation
    // Clear cancelController BEFORE publishing DONE so a late signal cannot cancel the next request.
    state.cancelController = undefined
    state.frameWaiter = undefined
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, inc)
    storeI64(ctrl, WORD_RES_LO, WORD_RES_HI, resultVal)
    Atomics.store(ctrl, WORD_FRAME_LEN, frameLen)
    Atomics.store(ctrl, WORD_FRAME_EOF, FrameEof.END)
    Atomics.store(ctrl, WORD_REPLY_FLAGS, replyFlags)
    Atomics.store(ctrl, WORD_REPLY_EPOCH, replyEpoch)
    Atomics.store(ctrl, WORD_ERRNO, ERRNO_NONE)
    Atomics.store(ctrl, WORD_STATE, LaneState.DONE)
    wakeLaneWaiters(ctrl, state.park, state.port)
    return true
  }

  /** A reply that hands `releases` to the lane; one it can no longer receive leaves them here. */
  private finishReleasing(
    state: AttachedLaneState,
    resultVal: bigint,
    frameLen: number,
    releases: readonly EndpointRelease[],
  ): void {
    const replyFlags = releases.length > 0 ? ReplyFlagBit.RELEASE_HERE : 0
    // Recorded before the reply publishes, so a retire that follows finds it.
    this.handover.handOver(state.view.laneId, state.view.ctrl, releases, replyFlags)
    if (!this.finishOk(state, resultVal, frameLen, replyFlags)) {
      this.handover.undelivered(state.view.laneId)
    }
  }

  private finishError(
    state: AttachedLaneState,
    errno: number,
    replyFlags = 0,
    replyEpoch = 0,
  ): void {
    if (!this.canAdmit(state)) return
    const ctrl = state.view.ctrl
    const inc = state.activeIncarnation
    state.cancelController = undefined
    state.frameWaiter = undefined
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, inc)
    Atomics.store(ctrl, WORD_FRAME_LEN, FRAME_LEN_NONE)
    Atomics.store(ctrl, WORD_FRAME_EOF, FrameEof.END)
    Atomics.store(ctrl, WORD_REPLY_FLAGS, replyFlags)
    Atomics.store(ctrl, WORD_REPLY_EPOCH, replyEpoch)
    Atomics.store(ctrl, WORD_ERRNO, errno === ERRNO_OWNER_LOST ? ERRNO_OWNER_LOST : errno)
    Atomics.store(ctrl, WORD_STATE, LaneState.DONE)
    wakeLaneWaiters(ctrl, state.park, state.port)
  }

  /**
   * The process row a lane attaches to. A lane attaching beside another live lane of the same
   * process (a sibling) carries the context's current caller and never changes it.
   */
  private ensureProcess(
    caller: CallerContext,
    laneId: number,
  ): ReturnType<FsContextTable["ensureProcess"]> {
    const existing = this.processTable.getProcess(caller.contextKey)
    if (existing) {
      const next = cloneCaller(caller)
      if (!callersEqual(existing.caller, next)) {
        if (this.hasOtherLaneForContext(caller.contextKey, laneId)) {
          throw new VfsErrnoError(Errno.EPERM, "A sibling lane must carry the context's caller")
        }
        this.processTable.setCaller(caller.contextKey, next)
        this.supervisor.bumpNamespaceEpoch()
      }
      return existing
    }
    return this.processTable.ensureProcess(cloneCaller(caller))
  }

  private getProcessCaller(contextKey: ContextKey, expectedGeneration: bigint): CallerContext {
    const proc = this.processTable.requireProcess(contextKey, expectedGeneration)
    return cloneCaller(proc.caller)
  }

  /** The slot an I/O request names (`arg0`), checked for `right`. */
  private requireIoEntry(
    state: AttachedLaneState,
    req: RequestSnapshot,
    right: bigint,
  ): ProcessFdEntry {
    return this.requireFdEntry(state, Number(req.arg0), right)
  }

  private requireFds(contextKey: ContextKey): ProcessFdTable {
    const proc = this.processTable.getProcess(contextKey)
    if (!proc) throw new VfsErrnoError(Errno.EBADF, "Process has exited")
    return proc.fds
  }

  private requireFdEntry(
    state: AttachedLaneState,
    fd: number,
    requiredRight?: bigint,
  ): ProcessFdEntry {
    return this.requireFds(state.activeContextKey).require(fd, requiredRight, state.descriptors)
  }

  private requireVfsEntry(
    state: AttachedLaneState,
    fd: number,
    requiredRight?: bigint,
  ): { readonly ofd: CanonicalOfd; readonly file: VfsOpenFile } {
    const entry = this.requireFdEntry(state, fd, requiredRight)
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.EINVAL, `Descriptor ${fd} is not a VFS file`)
    }
    return { ofd: entry.ofd, file: entry.ofd.resource.file }
  }
}
