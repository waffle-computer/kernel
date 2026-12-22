import { sinceBootNs } from "../../core/control/boot-clock.js"
import { SleepWaitKind, type SleepWait, type SleepEndpoint } from "../../core/control/sleep.js"
import type { DirectoryHandle } from "../directory.js"
import {
  EAGAIN,
  EBADF,
  EINTR,
  EINVAL,
  EIO,
  ENOENT,
  ENOSPC,
  ENOTTY,
  ENXIO,
  EPERM,
} from "../../core/control/errno.ts"
import {
  isParked,
  isPromised,
  trackRead,
  ReadTiming,
  TtySleeps,
  WITHDRAWN_READ,
  type DormantWaiter,
  type WakeTty,
  type ParkedWaiter,
  TtyReplies,
  TtyWaiterKind,
  type ReadWaiter,
  type SetterWaiter,
  setterMustWait,
  type TtyWaiter,
  type WriteWaiter,
} from "./waiters.js"
import { ProcessError, Signal } from "../types.js"
import {
  attachSessionControllingTtyPair,
  reserveHostSessionAttachPair,
  resizeHostMasterPair,
  retainHostSlaveTransferPair,
  type HostMasterAccess,
} from "./host-master.js"
import { dispatchTtyIoctl, type TtyIoctlAccess } from "./controller-ioctl.js"
import { TtyDiscipline, type TtyReadOutcome } from "./discipline.js"
import {
  MAX_TTY_GENERATION,
  TTY_FORK_CHILD_SIGTTIN_ERRNO,
  TTY_FORK_CHILD_SIGTTOU_ERRNO,
  TTY_JOB_CONTROL_RETRY,
  TTY_JOB_CONTROL_RETRY_ERRNO,
  TTY_OPEN_FLAGS_MASK,
  TtyFlushSelector,
  TtyOpenFlag,
  TtyTableWriter,
  type Termios,
  TtyRole,
} from "./table.js"
import { checkSlaveAccess, nextSlaveMode, SLAVE_INITIAL_MODE } from "./slave-access.js"
import { SignalClaim } from "../signals.js"
import {
  callerSignalClaim,
  HOST_TTY_CALLER,
  HOST_TTY_IMAGE_KEY,
  sleepingCaller,
  type TtyCaller,
} from "./caller.js"
import { type DecodedTtyEndpoint, type TtyWakeRead } from "./endpoint.js"

export interface TtyTransferRecord extends DecodedTtyEndpoint {
  readonly transferId: number
}

interface TtyGroupSignalOutcome {
  readonly callerStopped: boolean
  readonly callerHandled: boolean
}

export interface TtyControllerHost {
  signalGroup(
    sessionId: number,
    pgid: number,
    signal: number,
    caller?: TtyCaller,
  ): TtyGroupSignalOutcome | void
  signalSessionLeader(sessionId: number, signal: number): void
  hasLiveGroupInSession(sessionId: number, pgid: number): boolean
  isSigttinIgnoredOrBlocked?(caller: TtyCaller): boolean
  isSigttouIgnoredOrBlocked(caller: TtyCaller): boolean
  isOrphanedProcessGroup?(sessionId: number, pgid: number): boolean
  isCallerStopped?(caller: TtyCaller): boolean
  isCallerInterrupted?(caller: TtyCaller): boolean
  nowNs?(): bigint
  /** Optional timer override for deterministic VTIME testing. */
  setTimeout?(callback: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout?(handle: ReturnType<typeof setTimeout>): void
  /** Optional globally unique transfer ID allocator across roots in one owner Worker. */
  allocateTransferId?(): number
  /** Live caller lookup for rechecking session/pgid/liveness when a parked waiter resumes. */
  resolveCaller?(imageKey: number): TtyCaller | undefined
  /** Called whenever any TTY slot publishes a readiness change, waking root directory/park words. */
  onSlotNotify?(slot: number): void
  onControllingTty?(logicalPid: number, slot: number | undefined): void
  /** Optional initial endpoint ID / slot generation seed for deterministic boundary tests. */
  readonly initialEndpointId?: number
  readonly initialGeneration?: number
}

/**
 * Callback interface supplied when a blocking TTY request can park on the owner.
 * `tryClaim()` MUST atomically claim the parked lane (`PARKED -> CLAIMED`) before any queue
 * mutation and return `false` if the guest already cancelled the request.
 */
export interface TtyParkContext {
  onPark(): void
  tryClaim(): boolean
  complete(result: number, payload?: Uint8Array): void
  /** Non-mutating check for whether the parked request was cancelled or its image retired. */
  isCancelled?(): boolean
}

export type TtyOpResult =
  | { readonly kind: "done"; readonly result: number; readonly payload?: Uint8Array }
  | { readonly kind: "parked" }

const NS_PER_MS = 1_000_000
const MAX_READ_BYTES = 65_536
const MAX_TTY_ENDPOINT_ID = 0xffff_ffff

interface TtyPair {
  readonly slot: number
  readonly generation: number
  readonly masterEndpointId: number
  readonly slaveEndpointId: number
  readonly uid: number
  /** Permission bits and set-id bits; `chmod` of the slave changes them (`setSlaveMode`). */
  mode: number
  readonly discipline: TtyDiscipline
  locked: boolean
  openable: boolean
  pendingHostAttach: boolean
  sid: number
  foregroundPgid: number
  masterHolds: number
  slaveHolds: number
  transferHolds: number
  closingMaster: boolean
  termiosApplied: boolean
  wakingWaiters: boolean
  readonly waiters: TtyWaiter[]
  readonly replies: TtyReplies
}

interface EndpointLookup {
  readonly pair: TtyPair
  readonly role: TtyRole
}

const DEFAULT_HOST: TtyControllerHost = {
  signalGroup() {},
  signalSessionLeader() {},
  hasLiveGroupInSession: () => true,
  isSigttouIgnoredOrBlocked: () => false,
}

function fail(errno: number, message: string): ProcessError {
  return new ProcessError(errno, message)
}

/**
 * A handled SIGCONT interrupts a parked terminal wait with EINTR only for the image that runs the
 * handler: the main image outside a fork child for a process-directed SIGCONT, or the secondary
 * thread a SIGCONT was sent to. Every other image's waiter is woken and waits again.
 */
function interruptsOnHandledContinue(
  caller: TtyCaller,
  interruptedImageKeys: ReadonlySet<number>,
): boolean {
  if (caller.forkChild || callerSignalClaim(caller) === SignalClaim.MEMBER) return false
  return interruptedImageKeys.has(caller.imageKey)
}

/**
 * Single owner of all PTY state, queues, controlling-terminal associations, image holds,
 * transfer holds, and parked waiters for one runtime root.
 */
export class TtyController {
  readonly capacity: number
  private readonly writer: TtyTableWriter
  private readonly sleeps = new TtySleeps()
  private readonly now: () => bigint
  /** Logical pid -> imageKeys that parked/retried on job stop and await SIGCONT routing. */
  private readonly stoppedTtyWaiters = new Map<number, Set<number>>()
  private readonly host: TtyControllerHost
  private readonly initialGeneration: number
  private readonly slots: (TtyPair | undefined)[] = []
  private readonly generations: number[] = []
  private readonly endpoints = new Map<number, EndpointLookup>()
  /**
   * Live holds per process epoch: holder (the epoch's main image key) -> (endpointId ->
   * refCount). Every image of the epoch reaches them; the holder's retirement drops them.
   */
  private readonly holds = new Map<number, Map<number, number>>()
  /** In-flight spawn/exec transfer holds: transferId -> record. */
  private readonly transfers = new Map<number, TtyTransferRecord>()
  /** Per-logical-process controlling terminal slot (inherited on spawn; cleared by TIOCNOTTY). */
  private readonly processCtty = new Map<number, number>()
  /** Linux tty_old_pgrp belongs to the session leader and survives reuse of the PTY slot. */
  private readonly hungUpForeground = new Map<number, number>()
  private nextEndpointId = 1
  private nextTransferId = 1

  constructor(tableBuffer: SharedArrayBuffer, host: TtyControllerHost = DEFAULT_HOST) {
    this.writer = new TtyTableWriter(tableBuffer, host.onSlotNotify)
    this.capacity = this.writer.capacity
    this.host = host
    this.now = host.nowNs ?? sinceBootNs
    this.initialGeneration = host.initialGeneration ?? 0
    if (host.initialEndpointId !== undefined) this.nextEndpointId = host.initialEndpointId
  }

  get liveCount(): number {
    let count = 0
    for (let i = 0; i < this.slots.length; i++) if (this.slots[i]) count++
    return count
  }

  get activeTransferCount(): number {
    return this.transfers.size
  }

  /** Total parked waiters across all live PTY slots (for diagnostics & tests). */
  get parkedWaiterCount(): number {
    let count = 0
    for (let i = 0; i < this.slots.length; i++) count += this.slots[i]?.waiters.length ?? 0
    return count
  }

  /** Prune cancelled or stale parked waiters immediately without waiting for I/O readiness. */
  pruneCancelledWaiters(imageKey?: number): void {
    for (let i = 0; i < this.slots.length; i++) {
      const pair = this.slots[i]
      if (!pair || pair.waiters.length === 0) continue
      this.pruneCancelledOnPair(pair, imageKey)
    }
  }

  private pruneCancelledOnPair(pair: TtyPair, imageKey?: number): void {
    let removed = false
    for (let j = pair.waiters.length - 1; j >= 0; j--) {
      const waiter = pair.waiters[j]!
      if (!isParked(waiter)) continue
      if (imageKey !== undefined && waiter.imageKey !== imageKey) continue
      if (!waiter.settled && waiter.park.isCancelled?.() !== true) continue
      this.withdrawWaiter(pair, waiter)
      removed = true
      if (!pair.wakingWaiters) pair.waiters.splice(j, 1)
    }
    if (removed) this.wakeSetters(pair)
  }

  /** A blocked write that ends without writing lets the setters behind it go. */
  private wakeSetters(pair: TtyPair): void {
    if (pair.wakingWaiters || pair.closingMaster) return
    if (!pair.waiters.some((waiter) => waiter.kind === TtyWaiterKind.SETTER)) return
    this.wakeWaiters(pair)
    this.publish(pair)
  }

  /** Allocate a new PTY master/slave slot and grant one master hold to `caller.holder`. */
  openPtmx(caller: TtyCaller, flags: number): DecodedTtyEndpoint {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) throw fail(EINVAL, "invalid tty_openpt flags")
    if (this.nextEndpointId > MAX_TTY_ENDPOINT_ID - 1) {
      throw fail(ENOSPC, "TTY endpoint IDs exhausted")
    }
    const slot = this.findFreeSlot()
    if (slot < 0) throw fail(ENOSPC, "no free PTY slots available")
    const generation = ++this.generations[slot]!
    const masterEndpointId = this.nextEndpointId++
    const slaveEndpointId = this.nextEndpointId++
    const pair: TtyPair = {
      slot,
      generation,
      masterEndpointId,
      slaveEndpointId,
      uid: caller.uid,
      mode: SLAVE_INITIAL_MODE,
      discipline: new TtyDiscipline(),
      locked: true,
      openable: true,
      pendingHostAttach: false,
      sid: 0,
      foregroundPgid: 0,
      masterHolds: 0,
      slaveHolds: 0,
      transferHolds: 0,
      closingMaster: false,
      termiosApplied: false,
      wakingWaiters: false,
      waiters: [],
      replies: new TtyReplies(),
    }
    this.slots[slot] = pair
    this.endpoints.set(masterEndpointId, { pair, role: TtyRole.MASTER })
    this.endpoints.set(slaveEndpointId, { pair, role: TtyRole.SLAVE })
    this.addHold(caller.holder, pair, TtyRole.MASTER, masterEndpointId)
    this.publish(pair)
    return { slot, generation, endpointId: masterEndpointId, role: TtyRole.MASTER }
  }

  /** Open an unlocked host-held PTY master with initial geometry (`runtime.openTerminal` / `runtime.boot`). */
  openHostMaster(
    cols: number,
    rows: number,
    options?: {
      readonly owner?: { readonly uid: number; readonly gid: number }
      readonly console?: boolean
    },
  ): DecodedTtyEndpoint {
    const caller = options?.owner
      ? { ...HOST_TTY_CALLER, uid: options.owner.uid, gid: options.owner.gid }
      : HOST_TTY_CALLER
    const desc = this.openPtmx(caller, TtyOpenFlag.NOCTTY)
    const entry = this.requireHeldEndpoint(HOST_TTY_IMAGE_KEY, desc.endpointId)
    entry.pair.locked = false
    entry.pair.discipline.setWinsize({ rows, cols, xpixel: 0, ypixel: 0 })
    if (options?.console) this.writer.publishConsole(desc.slot, desc.generation)
    this.publish(entry.pair)
    return desc
  }

  /**
   * Begin a finite host close-and-drain: immediately hang up the slave end (refusing further slave
   * writes with `EIO` and delivering `SIGHUP`/`SIGCONT` to the controlling session) while keeping
   * the host master hold open so pending output bytes drain cleanly to EOF before `closeHold`.
   */
  beginHostCloseAndDrain(masterEndpointId: number): void {
    const count = this.holds.get(HOST_TTY_IMAGE_KEY)?.get(masterEndpointId)
    if (!count) return
    const entry = this.endpoints.get(masterEndpointId)
    if (!entry || entry.role !== TtyRole.MASTER) return
    if (entry.pair.discipline.masterOpen) this.handleMasterLastClose(entry.pair)
  }

  /** Hang up every open PTY pair in this root during forced boot teardown. */
  hangupAll(): void {
    for (let i = 0; i < this.slots.length; i++) {
      const pair = this.slots[i]
      if (pair && pair.discipline.masterOpen) this.handleMasterLastClose(pair)
    }
  }

  private hostMasterAccess(): HostMasterAccess {
    return {
      host: this.host,
      writer: this.writer,
      slots: this.slots,
      transfers: this.transfers,
      requireHostMaster: (id) => this.requireHeldEndpoint(HOST_TTY_IMAGE_KEY, id),
      nextTransferId: () =>
        this.host.allocateTransferId ? this.host.allocateTransferId() : this.nextTransferId++,
      retainSlaveRef: (pair) => this.retainEndpointRef(pair as TtyPair, TtyRole.SLAVE),
      publish: (pair) => this.publish(pair as TtyPair),
      detachSession: (pair) => this.detachSessionFromPair(pair as TtyPair),
      attachSession: (pair, sid, pgid) => this.attachSessionToPair(pair as TtyPair, sid, pgid),
    }
  }

  /** Resize a host-held PTY master and send `SIGWINCH` to its foreground process group if changed. */
  resizeHostMaster(masterEndpointId: number, cols: number, rows: number): void {
    resizeHostMasterPair(this.hostMasterAccess(), masterEndpointId, cols, rows)
  }

  /** Retain a slave transfer hold from a live host-held master for `runtime.spawn(..., { terminal })`. */
  retainHostSlaveTransfer(masterEndpointId: number): TtyTransferRecord {
    return retainHostSlaveTransferPair(this.hostMasterAccess(), masterEndpointId)
  }

  /** Reserve exclusive controlling-TTY attachment for a host command spawn (throws EBUSY if live). */
  reserveHostSessionAttach(masterEndpointId: number): {
    readonly slot: number
    readonly generation: number
  } {
    return reserveHostSessionAttachPair(this.hostMasterAccess(), masterEndpointId)
  }

  /** Release an uncommitted host controlling-TTY reservation on spawn rollback. */
  releaseHostSessionAttach(slot: number, generation: number): void {
    const pair = slot >= 0 && slot < this.slots.length ? this.slots[slot] : undefined
    if (pair && pair.generation === generation) pair.pendingHostAttach = false
  }

  /** Check whether a reserved host controlling-TTY attachment is still live before commit. */
  isHostSessionAttachReady(slot: number, generation: number): boolean {
    const pair = slot >= 0 && slot < this.slots.length ? this.slots[slot] : undefined
    return Boolean(
      pair &&
      pair.generation === generation &&
      pair.openable &&
      pair.discipline.masterOpen &&
      pair.pendingHostAttach &&
      pair.sid === 0,
    )
  }

  /** Attach a freshly spawned session leader to a live PTY slot as its controlling terminal. */
  attachSessionControllingTty(slot: number, generation: number, sessionId: number): boolean {
    return attachSessionControllingTtyPair(this.hostMasterAccess(), slot, generation, sessionId)
  }

  /** Open the slave peer of an already-held master endpoint (`tty_open_peer` / `TIOCGPTPEER`). */
  openPeerByMaster(caller: TtyCaller, masterEndpointId: number, flags: number): DecodedTtyEndpoint {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) throw fail(EINVAL, "invalid tty_open_peer flags")
    const entry = this.requireHeldEndpoint(caller.holder, masterEndpointId)
    if (entry.role !== TtyRole.MASTER) throw fail(ENOTTY, "descriptor is not a PTY master")
    return this.openSlavePair(caller, entry.pair, flags)
  }

  /** Open a slave by `(slot, expectedGeneration)` (backing `/dev/pts/N`). */
  openSlaveBySlot(
    caller: TtyCaller,
    slot: number,
    expectedGeneration: number,
    flags: number,
  ): DecodedTtyEndpoint {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) throw fail(EINVAL, "invalid tty open flags")
    const pair = slot >= 0 && slot < this.slots.length ? this.slots[slot] : undefined
    if (!pair || pair.generation !== expectedGeneration || !pair.openable) {
      throw fail(ENOENT, "PTY slave generation is not openable")
    }
    checkSlaveAccess(caller, pair, flags)
    return this.openSlavePair(caller, pair, flags)
  }

  /**
   * Change a slave's mode (`chmod` of `/dev/pts/N`, `fchmod` of a slave descriptor). As on devpts,
   * only the slave's owner or root may, and a caller outside the tty group cannot set set-group-id.
   */
  setSlaveMode(caller: TtyCaller, slot: number, expectedGeneration: number, mode: number): void {
    const pair = slot >= 0 && slot < this.slots.length ? this.slots[slot] : undefined
    if (!pair || pair.generation !== expectedGeneration) {
      throw fail(ENOENT, "PTY slave generation is gone")
    }
    pair.mode = nextSlaveMode(caller, pair, mode)
    this.publish(pair)
  }

  /** Open the caller's controlling terminal (`/dev/tty`). */
  openControllingTty(caller: TtyCaller, flags: number): DecodedTtyEndpoint {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) throw fail(EINVAL, "invalid /dev/tty open flags")
    const pair = this.controllingPairFor(caller)
    if (!pair || !pair.openable) throw fail(ENXIO, "process has no controlling terminal")
    return { ...this.openSlavePair(caller, pair, flags | TtyOpenFlag.NOCTTY), viaCtty: true }
  }

  /** Check whether `caller` currently holds a controlling terminal (for tests & `/dev/tty`). */
  controllingSlotOf(logicalPid: number): number | undefined {
    return this.processCtty.get(logicalPid)
  }

  /**
   * Describe `endpointId` for a lane of the caller's process that adopted its descriptor from
   * another lane: `EBADF` unless the process epoch holds it. It adds no hold; the adopting lane
   * uses the epoch's.
   */
  describeHeld(caller: TtyCaller, endpointId: number): DecodedTtyEndpoint {
    const entry = this.requireHeldEndpoint(caller.holder, endpointId)
    return {
      slot: entry.pair.slot,
      generation: entry.pair.generation,
      endpointId,
      role: entry.role,
    }
  }

  /** Verify holder `source` holds a live endpoint for a deferred exact-spawn transfer. */
  checkTransfer(source: number, endpointId: number): void {
    this.requireHeldEndpoint(source, endpointId)
  }

  /** Create a transfer hold for spawn/exec inheritance, checked against holder `source`. */
  retainTransfer(source: number, endpointId: number): TtyTransferRecord {
    const entry = this.requireHeldEndpoint(source, endpointId)
    const transferId = this.host.allocateTransferId
      ? this.host.allocateTransferId()
      : this.nextTransferId++
    entry.pair.transferHolds++
    this.retainEndpointRef(entry.pair, entry.role)
    const record: TtyTransferRecord = {
      transferId,
      slot: entry.pair.slot,
      generation: entry.pair.generation,
      endpointId,
      role: entry.role,
    }
    this.transfers.set(transferId, record)
    return record
  }

  /** Adopt a transfer hold exactly once into holder `target` on admission. */
  adoptTransfer(target: number, transferId: number): DecodedTtyEndpoint {
    const record = this.transfers.get(transferId)
    if (!record) throw fail(EBADF, "unknown or already-adopted TTY transfer")
    this.transfers.delete(transferId)
    const entry = this.endpoints.get(record.endpointId)
    if (!entry || entry.pair.generation !== record.generation) {
      throw fail(EBADF, "TTY transfer target is no longer live")
    }
    entry.pair.transferHolds--
    this.addHoldRecord(target, record.endpointId)
    this.publish(entry.pair)
    return {
      slot: record.slot,
      generation: record.generation,
      endpointId: record.endpointId,
      role: record.role,
    }
  }

  /** Idempotently release an unadopted transfer hold (failed spawn/exec/admission rollback). */
  releaseTransfer(transferId: number): void {
    const record = this.transfers.get(transferId)
    if (!record) return
    this.transfers.delete(transferId)
    const entry = this.endpoints.get(record.endpointId)
    if (!entry || entry.pair.generation !== record.generation) return
    entry.pair.transferHolds--
    this.releaseEndpointRef(entry.pair, entry.role)
  }

  /** Release one hold of holder `holder` for `endpointId` (called on `close`). */
  closeHold(holder: number, endpointId: number): void {
    const holds = this.holds.get(holder)
    const count = holds?.get(endpointId)
    if (!holds || !count) return
    if (count > 1) {
      holds.set(endpointId, count - 1)
    } else {
      this.sleeps.release(holder, endpointId)
      holds.delete(endpointId)
      if (holds.size === 0) this.holds.delete(holder)
    }
    const entry = this.endpoints.get(endpointId)
    if (!entry) return
    this.releaseEndpointRef(entry.pair, entry.role)
  }

  /**
   * Cancel the parked waiters of `imageKey` on image retirement, and release the holds it keeps
   * when it is a holder. A thread image holds nothing under its own key.
   */
  retireImage(imageKey: number): void {
    this.cancelImageWaiters(imageKey)
    this.releaseHolds(imageKey)
  }

  /** Cancel the parked waiters of a retiring image. */
  cancelImageWaiters(imageKey: number): void {
    this.clearStoppedTtyWaiter(imageKey)
    for (let i = 0; i < this.slots.length; i++) {
      const pair = this.slots[i]
      if (!pair) continue
      this.cancelWaitersForImage(pair, imageKey)
    }
  }

  /** Release every hold of `holder` once its epoch ended. */
  releaseHolds(holder: number): void {
    this.sleeps.release(holder)
    const holds = this.holds.get(holder)
    if (!holds) return
    this.holds.delete(holder)
    for (const [endpointId, count] of Array.from(holds.entries())) {
      const entry = this.endpoints.get(endpointId)
      if (!entry) continue
      for (let n = 0; n < count; n++) this.releaseEndpointRef(entry.pair, entry.role)
    }
  }

  /** Propagate controlling terminal inheritance across spawn when staying in the same session. */
  onSpawnProcess(parentLogicalPid: number, childLogicalPid: number, newSession: boolean): void {
    this.setControllingTty(
      childLogicalPid,
      newSession ? undefined : this.processCtty.get(parentLogicalPid),
    )
  }

  /** `setsid()` detaches the caller from any prior controlling terminal. */
  onSetsid(logicalPid: number): void {
    this.setControllingTty(logicalPid, undefined)
  }

  /** An attached PTY sends HUP on leader exit. After hangup the saved group also gets CONT. */
  onSessionLeaderExit(
    sessionId: number,
  ): { readonly sid: number; readonly pgid: number } | undefined {
    this.setControllingTty(sessionId, undefined)
    const previous = this.hungUpForeground.get(sessionId)
    if (previous !== undefined) {
      this.hungUpForeground.delete(sessionId)
      this.host.signalGroup(sessionId, previous, Signal.SIGHUP)
      this.host.signalGroup(sessionId, previous, Signal.SIGCONT)
      return { sid: sessionId, pgid: previous }
    }
    let signalled: { readonly sid: number; readonly pgid: number } | undefined
    for (let i = 0; i < this.slots.length; i++) {
      const pair = this.slots[i]
      if (!pair || pair.sid !== sessionId) continue
      const fg = pair.foregroundPgid
      this.detachSessionFromPair(pair)
      if (fg > 0) {
        this.host.signalGroup(sessionId, fg, Signal.SIGHUP)
        signalled = { sid: sessionId, pgid: fg }
      }
      this.publish(pair)
    }
    return signalled
  }

  /** Sessions whose leader exit still has terminal work, even after the last master closed. */
  trackedSessionIds(): number[] {
    const sids = Array.from(this.hungUpForeground.keys())
    for (let i = 0; i < this.slots.length; i++) {
      const pair = this.slots[i]
      if (pair && pair.sid > 0) sids.push(pair.sid)
    }
    return sids
  }

  /** Logical PIDs currently tracked by controlling-terminal attachment or stopped-waiter state. */
  trackedLogicalPids(): number[] {
    const pids = new Set<number>(this.processCtty.keys())
    for (const pid of this.stoppedTtyWaiters.keys()) pids.add(pid)
    return Array.from(pids)
  }

  /** Image keys currently parked on any PTY waiter for `logicalPid`. */
  parkedImageKeysForLogical(logicalPid: number): number[] {
    const keys: number[] = []
    for (let i = 0; i < this.slots.length; i++) {
      const pair = this.slots[i]
      if (!pair) continue
      for (let w = 0; w < pair.waiters.length; w++) {
        const waiter = pair.waiters[w]!
        if (isParked(waiter) && !waiter.settled && waiter.caller.logicalPid === logicalPid)
          keys.push(waiter.imageKey)
      }
    }
    return keys
  }

  /** Consume and return image keys recorded for `logicalPid` during job-stop retry or cancellation. */
  takeStoppedTtyWaiters(logicalPid: number): number[] {
    const set = this.stoppedTtyWaiters.get(logicalPid)
    if (!set) return []
    this.stoppedTtyWaiters.delete(logicalPid)
    return Array.from(set)
  }

  /** Called by owner right after SIGCONT clears `jobStop`: latch interrupted waiters and re-drive pairs. */
  onProcessContinued(logicalPid: number, interruptedImageKeys: ReadonlySet<number>): void {
    for (let i = 0; i < this.slots.length; i++) {
      const pair = this.slots[i]
      if (!pair || pair.waiters.length === 0) continue
      if (!this.latchContinuedWaiters(pair, logicalPid, interruptedImageKeys)) continue
      // Last master close drives the waiters after SIGCONT and publishes after
      // discarding unread input. A later continue must publish its own replies.
      if (pair.wakingWaiters || pair.closingMaster) continue
      this.wakeWaiters(pair)
      this.publish(pair)
    }
  }

  private latchContinuedWaiters(
    pair: TtyPair,
    logicalPid: number,
    interruptedImageKeys: ReadonlySet<number>,
  ): boolean {
    let matched = false
    for (let w = 0; w < pair.waiters.length; w++) {
      const waiter = pair.waiters[w]!
      if (waiter.settled) continue
      if (!isParked(waiter)) {
        if (waiter.kind !== TtyWaiterKind.RESUMING_READ && waiter.handle.pid === logicalPid)
          matched = true
        continue
      }
      if (waiter.caller.logicalPid !== logicalPid) continue
      matched = true
      if (!interruptsOnHandledContinue(waiter.caller, interruptedImageKeys)) continue
      waiter.interrupted = true
    }
    return matched
  }

  /** A zombie keeps just the slot number so session detach or hangup can clear its row. */
  onProcessExit(logicalPid: number, zombie: boolean): void {
    if (!zombie) this.setControllingTty(logicalPid, undefined)
    this.stoppedTtyWaiters.delete(logicalPid)
  }

  private recordStoppedTtyWaiter(logicalPid: number, imageKey: number): void {
    if (imageKey === HOST_TTY_IMAGE_KEY || logicalPid <= 0) return
    let set = this.stoppedTtyWaiters.get(logicalPid)
    if (!set) {
      set = new Set()
      this.stoppedTtyWaiters.set(logicalPid, set)
    }
    set.add(imageKey)
  }

  private clearStoppedTtyWaiter(imageKey: number): void {
    if (imageKey === HOST_TTY_IMAGE_KEY) return
    for (const [logicalPid, set] of Array.from(this.stoppedTtyWaiters.entries())) {
      if (!set.delete(imageKey)) continue
      if (set.size === 0) this.stoppedTtyWaiters.delete(logicalPid)
    }
  }

  private checkFirstPassStopped(caller: TtyCaller): TtyOpResult | undefined {
    if (caller.imageKey === HOST_TTY_IMAGE_KEY) return undefined
    if (this.host.isCallerStopped?.(caller)) {
      this.recordStoppedTtyWaiter(caller.logicalPid, caller.imageKey)
      return { kind: "done", result: TTY_JOB_CONTROL_RETRY }
    }
    this.clearStoppedTtyWaiter(caller.imageKey)
    return undefined
  }

  private sleepPair(holder: number, endpoint: SleepEndpoint): TtyPair | undefined {
    const entry = this.endpoints.get(endpoint.endpointId)
    if (entry?.role !== TtyRole.SLAVE || !this.holds.get(holder)?.has(endpoint.endpointId)) return
    if (entry.pair.generation === endpoint.generation) return entry.pair
  }

  canSleep(holder: number, wait: SleepWait, handle: DirectoryHandle): boolean {
    const caller = sleepingCaller(handle)
    if (!caller || caller.stopped) return false
    if (wait.kind === SleepWaitKind.POLL) {
      return (
        wait.endpoints.length > 0 &&
        wait.endpoints.every((endpoint) => {
          const d = this.sleepPair(holder, endpoint)?.discipline
          return d !== undefined && d.masterOpen && !d.slaveReadiness().readable
        })
      )
    }
    const pair = this.sleepPair(holder, wait)
    if (
      !pair ||
      !Number.isInteger(wait.maxBytes) ||
      wait.maxBytes <= 0 ||
      wait.maxBytes > MAX_READ_BYTES
    )
      return false
    const d = pair.discipline
    return (
      (d.isCanonical || !d.vtime) &&
      !d.parkedSlaveReady(wait.maxBytes, false) &&
      !this.isBackgroundOnCtty(caller, pair)
    )
  }

  /** The capture can race input. Publish all subscriptions before rechecking any of them. */
  armSleep(
    sleepId: number,
    handle: DirectoryHandle,
    holder: number,
    wait: SleepWait,
    onWake: WakeTty,
  ): void {
    const endpoints = wait.kind === SleepWaitKind.POLL ? wait.endpoints : [wait]
    const pairs = new Set<TtyPair>()
    for (const endpoint of endpoints) {
      const pair = this.sleepPair(holder, endpoint)
      if (!pair) return onWake(sleepId)
      pairs.add(pair)
    }
    if (!pairs.size) return onWake(sleepId)
    for (const pair of pairs) this.pruneCancelledOnPair(pair)
    this.sleeps.arm(sleepId, handle, holder, wait, Array.from(pairs), onWake)
    for (const pair of pairs) {
      this.wakeWaiters(pair)
      this.publish(pair)
    }
  }

  wakeSleep(sleepId: number): void {
    this.sleeps.wake(sleepId)
  }

  /** At WAKE_READY the new main image becomes the holder. No endpoint is closed or re-opened. */
  adoptSleep(sleepId: number, holder: number, newHolder: number): void {
    const holds = this.holds.get(holder)
    if (!holds || this.holds.has(newHolder) || !this.sleeps.adopt(sleepId, holder, newHolder))
      throw fail(EBADF, "stale terminal sleep adoption")
    this.holds.set(newHolder, holds)
    this.holds.delete(holder)
  }

  cancelSleep(sleepId: number): void {
    this.sleeps.cancel(sleepId)
  }

  /** Read from a held master or slave endpoint (supports blocking park + VMIN/VTIME timers). */
  read(
    caller: TtyCaller,
    endpointId: number,
    maxBytes: number,
    nonBlock: boolean,
    park?: TtyParkContext,
    keepOpenOnSlaveHup = false,
    wakeRead?: TtyWakeRead,
  ): TtyOpResult {
    const entry = this.requireHeldEndpoint(caller.holder, endpointId)
    if (maxBytes < 0 || maxBytes > MAX_READ_BYTES) throw fail(EINVAL, "invalid TTY read length")
    const stopped = this.checkFirstPassStopped(caller)
    if (stopped) return stopped
    if (wakeRead?.sleepId !== undefined)
      return this.resumeRead(caller, entry, maxBytes, wakeRead.sleepId, wakeRead.nonblocking, park)
    if (wakeRead) {
      if (
        entry.role !== TtyRole.SLAVE ||
        caller.forkChild ||
        callerSignalClaim(caller) !== SignalClaim.MAIN
      )
        throw fail(EBADF, "invalid caller for a withdrawable terminal read")
      this.pruneCancelledOnPair(entry.pair, caller.imageKey)
      this.sleeps.release(caller.holder)
    }
    if (entry.role === TtyRole.SLAVE) this.checkBackgroundRead(caller, entry.pair)

    const immediate =
      entry.role === TtyRole.MASTER
        ? entry.pair.discipline.readMaster(maxBytes)
        : entry.pair.discipline.readSlave(maxBytes, false, nonBlock)

    // Only a master read ends in EIO; a hung-up slave reads end-of-file.
    if (immediate.kind === "eio") {
      if (!keepOpenOnSlaveHup) return { kind: "done", result: -EIO }
      if (!entry.pair.discipline.masterOpen) return { kind: "done", result: 0 }
    }
    if (immediate.kind === "data") {
      this.afterIoProgress(entry.pair, immediate.signals)
      return { kind: "done", result: immediate.bytes.byteLength, payload: immediate.bytes }
    }
    if (nonBlock || !park) return { kind: "done", result: -EAGAIN }

    return this.parkRead(
      caller,
      entry,
      maxBytes,
      park,
      keepOpenOnSlaveHup,
      new ReadTiming(),
      wakeRead ? WITHDRAWN_READ : undefined,
    )
  }

  /** A signal ended the caller's read. A waiter it cancelled can still await its pruning. */
  abandonRead(caller: TtyCaller): void {
    this.pruneCancelledWaiters(caller.imageKey)
    this.sleeps.release(caller.holder)
  }

  private resumeRead(
    caller: TtyCaller,
    entry: EndpointLookup,
    maxBytes: number,
    sleepId: number,
    nonblocking: boolean,
    park?: TtyParkContext,
  ): TtyOpResult {
    const { pair } = entry
    this.pruneCancelledOnPair(pair, caller.imageKey)
    const read = this.sleeps.retry(caller.holder, sleepId)
    if (
      entry.role !== TtyRole.SLAVE ||
      caller.forkChild ||
      callerSignalClaim(caller) !== SignalClaim.MAIN
    )
      throw fail(EBADF, "invalid caller for resumed terminal read")
    if (!read || read.pid !== caller.pid || read.pair !== pair || maxBytes !== read.maxBytes)
      throw fail(EBADF, "stale terminal read")
    // From here a signal handler can run, and only one with SA_RESTART lets the program ask again.
    read.promised = false
    try {
      this.checkBackgroundRead(caller, pair)
    } catch (error) {
      if (error instanceof ProcessError && error.errno === EIO) this.sleeps.release(caller.holder)
      throw error
    }
    const d = pair.discipline
    const { timing } = read
    timing.update(d, this.now)
    const expired = timing.deadlineNs !== undefined && this.now() >= timing.deadlineNs
    if (!nonblocking && !d.parkedSlaveReady(maxBytes, expired)) {
      if (!park) return { kind: "done", result: -EAGAIN }
      this.sleeps.release(caller.holder)
      return this.parkRead(caller, entry, maxBytes, park, false, timing, sleepId)
    }
    this.sleeps.release(caller.holder)
    const outcome = read.hungUp ?? d.readParkedSlave(maxBytes, expired, nonblocking)
    if (outcome.kind === "eio") return { kind: "done", result: -EIO }
    if (outcome.kind !== "data") return { kind: "done", result: -EAGAIN }
    this.afterIoProgress(pair, outcome.signals)
    return { kind: "done", result: outcome.bytes.byteLength, payload: outcome.bytes }
  }

  private parkRead(
    caller: TtyCaller,
    entry: EndpointLookup,
    maxBytes: number,
    park: TtyParkContext,
    keepOpenOnSlaveHup: boolean,
    timing: ReadTiming,
    wakeId?: number,
  ): TtyOpResult {
    park.onPark()
    const waiter: ReadWaiter = {
      kind: TtyWaiterKind.READ,
      imageKey: caller.imageKey,
      caller,
      role: entry.role,
      maxBytes,
      keepOpenOnSlaveHup: keepOpenOnSlaveHup && entry.role === TtyRole.MASTER,
      park,
      timing,
      wakeId,
      timerExpired: false,
      interrupted: false,
      settled: false,
    }
    entry.pair.waiters.push(waiter)
    this.reconcileReadTimer(entry.pair, waiter)
    this.armReadTimerIfNeeded(entry.pair, waiter)
    return { kind: "parked" }
  }

  /** Whether a write of `count` bytes goes in whole now, or fails at once. */
  takesWhole(caller: TtyCaller, endpointId: number, count: number): boolean {
    const { role, pair } = this.requireHeldEndpoint(caller.holder, endpointId)
    return pair.discipline.takesWhole(role, count)
  }

  backgroundSlave(caller: TtyCaller): number | undefined {
    const pair = this.controllingPairFor(caller)
    if (pair?.discipline.tostop && this.isBackgroundOnCtty(caller, pair))
      return pair.slaveEndpointId
    return undefined
  }

  /** Cleanup cannot stop a job or leave a waiter behind. */
  diagnostic(
    caller: TtyCaller,
    endpointId: number,
    bytes: Uint8Array,
    suppressed: boolean,
  ): number {
    const entry = this.requireHeldEndpoint(caller.holder, endpointId)
    if (entry.role !== TtyRole.SLAVE || this.host.isCallerStopped?.(caller)) return -EIO
    if (!suppressed && this.backgroundSlave(caller) === endpointId) return -EIO
    const op = this.writeAdmitted(caller, entry, bytes, true)
    return op.kind === "done" ? op.result : -EIO
  }

  /** Write to a held master or slave endpoint (supports blocking park + TOSTOP check). */
  write(
    caller: TtyCaller,
    endpointId: number,
    bytes: Uint8Array,
    nonBlock: boolean,
    park?: TtyParkContext,
  ): TtyOpResult {
    const entry = this.requireHeldEndpoint(caller.holder, endpointId)
    const stopped = this.checkFirstPassStopped(caller)
    if (stopped) return stopped
    if (entry.role === TtyRole.SLAVE) this.checkBackgroundWrite(caller, entry.pair)
    return this.writeAdmitted(caller, entry, bytes, nonBlock, park)
  }

  private writeAdmitted(
    caller: TtyCaller,
    entry: EndpointLookup,
    bytes: Uint8Array,
    nonBlock: boolean,
    park?: TtyParkContext,
  ): TtyOpResult {
    if (!entry.pair.discipline.masterOpen) return { kind: "done", result: -EIO }
    if (bytes.byteLength === 0) return { kind: "done", result: 0 }

    const result = this.tryWrite(entry.pair, entry.role, bytes)
    if (result.eio) return { kind: "done", result: -EIO }
    if (result.consumed > 0) {
      this.afterIoProgress(entry.pair, result.signals)
      return { kind: "done", result: result.consumed }
    }
    if (nonBlock || !park) return { kind: "done", result: -EAGAIN }

    park.onPark()
    entry.pair.waiters.push({
      kind: TtyWaiterKind.WRITE,
      imageKey: caller.imageKey,
      caller,
      role: entry.role,
      bytes: bytes.slice(),
      park,
      interrupted: false,
      settled: false,
    })
    return { kind: "parked" }
  }

  private ioctlAccess(): TtyIoctlAccess {
    return {
      host: this.host,
      writer: this.writer,
      requireHeldEndpoint: (holder, id) => this.requireHeldEndpoint(holder, id),
      checkFirstPassStopped: (caller) => this.checkFirstPassStopped(caller),
      checkMutateAuthorization: (caller, entry) =>
        this.checkMutateAuthorization(caller, entry as EndpointLookup),
      checkSlaveMutate: (caller, pair) => this.checkSlaveMutate(caller, pair as TtyPair),
      controllingPairFor: (caller) => this.controllingPairFor(caller),
      setControllingTty: (pid, slot) => this.setControllingTty(pid, slot),
      setForeground: (pair, pgid) => this.setForeground(pair as TtyPair, pgid),
      attachSessionToPair: (pair, sid, pgid) =>
        this.attachSessionToPair(pair as TtyPair, sid, pgid),
      detachSessionFromPair: (pair) => this.detachSessionFromPair(pair as TtyPair),
      openPeerByMaster: (caller, id, flags) => this.openPeerByMaster(caller, id, flags),
      applyTermiosDirect: (pair, next, flushInput) =>
        this.applyTermiosDirect(pair as TtyPair, next, flushInput),
      afterIoProgress: (pair, signals) => this.afterIoProgress(pair as TtyPair, signals),
      wakeWaiters: (pair) => this.wakeWaiters(pair as TtyPair),
      publish: (pair) => this.publish(pair as TtyPair),
    }
  }

  /** Dispatch all 18 Linux generic TTY ioctl requests. */
  ioctl(
    caller: TtyCaller,
    endpointId: number,
    request: number,
    argInt: number,
    payload: Uint8Array,
    park?: TtyParkContext,
  ): TtyOpResult {
    return dispatchTtyIoctl(this.ioctlAccess(), caller, endpointId, request, argInt, payload, park)
  }

  /** Clean up every timer, wake all parked waiters with EIO, and clear all slots. */
  dispose(): void {
    this.sleeps.clear()
    for (let i = 0; i < this.slots.length; i++) {
      const pair = this.slots[i]
      if (!pair) continue
      for (const waiter of pair.waiters) {
        if (!isParked(waiter)) continue
        this.clearWaiterTimer(waiter)
        if (!waiter.settled && waiter.park.tryClaim()) {
          waiter.settled = true
          waiter.park.complete(-EIO)
        }
      }
      pair.waiters.length = 0
      this.detachSessionFromPair(pair)
      pair.discipline.clearAll()
      this.slots[i] = undefined
      this.publishCleared(pair)
    }
    this.endpoints.clear()
    this.holds.clear()
    this.transfers.clear()
    this.processCtty.clear()
    this.hungUpForeground.clear()
  }

  private applyTermiosDirect(pair: TtyPair, next: Termios, flushInput: boolean): readonly number[] {
    const signals: number[] = []
    if (flushInput) {
      for (const s of pair.discipline.flush(TtyFlushSelector.TCIFLUSH)) signals.push(s)
    }
    for (const s of pair.discipline.setTermiosNow(next)) signals.push(s)
    pair.termiosApplied = true
    return signals
  }

  private openSlavePair(caller: TtyCaller, pair: TtyPair, flags: number): DecodedTtyEndpoint {
    if (!pair.openable || !pair.discipline.masterOpen)
      throw fail(ENOENT, "PTY is no longer openable")
    if (pair.locked) throw fail(EIO, "PTY slave is locked")
    this.addHold(caller.holder, pair, TtyRole.SLAVE, pair.slaveEndpointId)
    if (
      !caller.forkChild &&
      (flags & TtyOpenFlag.NOCTTY) === 0 &&
      caller.logicalPid === caller.sid &&
      pair.sid === 0 &&
      !pair.pendingHostAttach &&
      this.controllingPairFor(caller) === undefined
    ) {
      this.attachSessionToPair(pair, caller.sid, caller.pgid)
    }
    this.publish(pair)
    return {
      slot: pair.slot,
      generation: pair.generation,
      endpointId: pair.slaveEndpointId,
      role: TtyRole.SLAVE,
    }
  }

  private setControllingTty(pid: number, slot: number | undefined): void {
    if (this.processCtty.get(pid) === slot) return
    if (slot === undefined) this.processCtty.delete(pid)
    else this.processCtty.set(pid, slot)
    this.host.onControllingTty?.(pid, slot)
  }

  private setForeground(pair: TtyPair, pgid: number): void {
    pair.foregroundPgid = pgid
    this.writer.publishForeground(pair.slot, pair.sid, pgid)
  }

  private attachSessionToPair(pair: TtyPair, sid: number, pgid: number): void {
    this.hungUpForeground.delete(sid)
    pair.sid = sid
    this.setForeground(pair, pgid)
    this.setControllingTty(sid, pair.slot)
  }

  private detachSessionFromPair(pair: TtyPair): void {
    pair.sid = 0
    this.setForeground(pair, 0)
    for (const [logicalPid, slot] of Array.from(this.processCtty.entries())) {
      if (slot === pair.slot) this.setControllingTty(logicalPid, undefined)
    }
  }

  private controllingPairFor(caller: Pick<TtyCaller, "logicalPid" | "sid">): TtyPair | undefined {
    const slot = this.processCtty.get(caller.logicalPid)
    if (slot === undefined) return undefined
    const pair = this.slots[slot]
    if (!pair || pair.sid !== caller.sid) return undefined
    return pair
  }

  private isBackgroundOnCtty(
    caller: Pick<TtyCaller, "logicalPid" | "sid" | "pgid">,
    pair: TtyPair,
  ): boolean {
    if (this.controllingPairFor(caller) !== pair) return false
    return pair.foregroundPgid > 0 && caller.pgid !== pair.foregroundPgid
  }

  private checkBackgroundRead(caller: TtyCaller, pair: TtyPair): void {
    if (!this.isBackgroundOnCtty(caller, pair)) return
    if (
      this.host.isSigttinIgnoredOrBlocked?.(caller) ||
      this.host.isOrphanedProcessGroup?.(caller.sid, caller.pgid)
    ) {
      throw fail(EIO, "background process group read from controlling terminal")
    }
    if (caller.forkChild) {
      if (caller.forkChildSigttinHandled) {
        throw fail(TTY_FORK_CHILD_SIGTTIN_ERRNO, "fork child caught SIGTTIN")
      }
      throw fail(EIO, "fork child cannot stop on background SIGTTIN")
    }
    const outcome = this.host.signalGroup(caller.sid, caller.pgid, Signal.SIGTTIN, caller)
    if (outcome?.callerHandled) {
      throw fail(EINTR, "background process group caught SIGTTIN")
    }
    this.recordStoppedTtyWaiter(caller.logicalPid, caller.imageKey)
    throw fail(TTY_JOB_CONTROL_RETRY_ERRNO, "background process group stopped on SIGTTIN")
  }

  private checkBackgroundWrite(caller: TtyCaller, pair: TtyPair): void {
    if (!pair.discipline.tostop) return
    this.checkBackgroundMutate(caller, pair, "write to controlling terminal with TOSTOP")
  }

  private checkSessionForMutate(caller: TtyCaller, pair: TtyPair): void {
    if (pair.sid > 0 && caller.sid !== pair.sid) {
      throw fail(EPERM, "terminal belongs to a different session")
    }
  }

  private checkBackgroundMutate(
    caller: TtyCaller,
    pair: TtyPair,
    context = "terminal mutation",
  ): void {
    if (!this.isBackgroundOnCtty(caller, pair)) return
    if (this.host.isSigttouIgnoredOrBlocked(caller)) return
    if (this.host.isOrphanedProcessGroup?.(caller.sid, caller.pgid)) {
      throw fail(EIO, `orphaned background process group ${context}`)
    }
    if (caller.forkChild) {
      if (caller.forkChildSigttouHandled) {
        throw fail(TTY_FORK_CHILD_SIGTTOU_ERRNO, "fork child caught SIGTTOU")
      }
      throw fail(EIO, `fork child cannot stop on background ${context}`)
    }
    const outcome = this.host.signalGroup(caller.sid, caller.pgid, Signal.SIGTTOU, caller)
    if (outcome?.callerHandled) {
      throw fail(EINTR, "background process group caught SIGTTOU")
    }
    this.recordStoppedTtyWaiter(caller.logicalPid, caller.imageKey)
    throw fail(TTY_JOB_CONTROL_RETRY_ERRNO, "background process group stopped on SIGTTOU")
  }

  private checkSlaveMutate(caller: TtyCaller, pair: TtyPair): void {
    this.checkSessionForMutate(caller, pair)
    this.checkBackgroundMutate(caller, pair)
  }

  private checkMutateAuthorization(caller: TtyCaller, entry: EndpointLookup): void {
    this.checkSessionForMutate(caller, entry.pair)
    if (entry.role === TtyRole.SLAVE) this.checkBackgroundMutate(caller, entry.pair)
  }

  private tryWrite(
    pair: TtyPair,
    role: TtyRole,
    bytes: Uint8Array,
  ): { readonly consumed: number; readonly signals: readonly number[]; readonly eio: boolean } {
    if (role === TtyRole.MASTER) {
      if (!pair.discipline.masterOpen) return { consumed: 0, signals: [], eio: true }
      const outcome = pair.discipline.writeMaster(bytes)
      return { consumed: outcome.consumed, signals: outcome.signals, eio: false }
    }
    const consumed = pair.discipline.writeSlave(bytes)
    if (consumed < 0) return { consumed: 0, signals: [], eio: true }
    return { consumed, signals: [], eio: false }
  }

  private afterIoProgress(pair: TtyPair, signals: readonly number[]): void {
    this.deliverDisciplineSignals(pair, signals)
    this.wakeWaiters(pair)
    this.publish(pair)
  }

  private deliverDisciplineSignals(pair: TtyPair, signals: readonly number[]): void {
    if (signals.length === 0 || pair.sid <= 0 || pair.foregroundPgid <= 0) return
    for (let i = 0; i < signals.length; i++) {
      this.host.signalGroup(pair.sid, pair.foregroundPgid, signals[i]!)
    }
  }

  private wakeWaiters(pair: TtyPair): void {
    if (pair.wakingWaiters) return
    pair.wakingWaiters = true
    try {
      let progressed = true
      while (progressed && pair.waiters.length > 0) {
        progressed = this.runWaiterPass(pair)
      }
    } finally {
      pair.wakingWaiters = false
    }
  }

  private runWaiterPass(pair: TtyPair): boolean {
    let progressed = false
    for (let i = 0; i < pair.waiters.length;) {
      const waiter = pair.waiters[i]!
      const step = this.stepWaiter(pair, waiter)
      if (step === "removed") {
        pair.waiters.splice(i, 1)
        progressed = true
        continue
      }
      i++
    }
    return progressed
  }

  private recordStoppedIfCancelled(waiter: ParkedWaiter): void {
    if (waiter.settled || waiter.imageKey === HOST_TTY_IMAGE_KEY) return
    const current = this.resolveWaiterCaller(waiter)
    if (current && this.host.isCallerStopped?.(current)) {
      this.recordStoppedTtyWaiter(current.logicalPid, current.imageKey)
    }
  }

  private withdrawWaiter(pair: TtyPair, waiter: ParkedWaiter): "removed" {
    if (waiter.settled) return "removed"
    this.clearWaiterTimer(waiter)
    waiter.settled = true
    if (waiter.kind === TtyWaiterKind.READ) this.sleeps.withdraw(pair, waiter)
    return "removed"
  }

  private stepDormant(pair: TtyPair, waiter: DormantWaiter): "removed" | "waiting" {
    const { sleepId, handle, onWake } = waiter
    const caller = sleepingCaller(handle)
    if (!caller) {
      this.cancelSleep(sleepId)
      return "removed"
    }
    if (waiter.kind === TtyWaiterKind.DORMANT_POLL) {
      const ready = pair.discipline.slaveReadiness()
      if (!ready.readable && !ready.hangup) return "waiting"
    } else {
      trackRead(waiter.read, this.now)
      const background = this.isBackgroundOnCtty(caller, pair)
      if (background && this.stopSleepingReader(caller)) return "waiting"
      const ready =
        waiter.read.timing.deadlineNs !== undefined ||
        pair.discipline.parkedSlaveReady(waiter.read.maxBytes, false)
      if (!background && !ready) return "waiting"
      waiter.read.promised = !background
    }
    this.wakeSleep(sleepId)
    onWake(sleepId)
    return "removed"
  }

  private stopSleepingReader(caller: NonNullable<ReturnType<typeof sleepingCaller>>): boolean {
    if (caller.stopped) return true
    if (!caller.defaultStop || this.host.isOrphanedProcessGroup?.(caller.sid, caller.pgid))
      return false
    this.host.signalGroup(caller.sid, caller.pgid, Signal.SIGTTIN)
    return true
  }

  private stepWaiter(pair: TtyPair, waiter: TtyWaiter): "removed" | "waiting" {
    if (waiter.settled) return "removed"
    if (waiter.kind === TtyWaiterKind.RESUMING_READ) {
      if (!pair.closingMaster) trackRead(waiter, this.now)
      return "waiting"
    }
    if (!isParked(waiter)) return this.stepDormant(pair, waiter)
    if (waiter.park.isCancelled?.() === true) {
      this.recordStoppedIfCancelled(waiter)
      return this.withdrawWaiter(pair, waiter)
    }
    if (waiter.kind === TtyWaiterKind.SETTER) return this.tryAdvanceSetter(pair, waiter)
    if (waiter.kind === TtyWaiterKind.WRITE) return this.tryAdvanceWrite(pair, waiter)
    return this.tryAdvanceRead(pair, waiter)
  }

  private resolveWaiterCaller(waiter: ParkedWaiter): TtyCaller | undefined {
    if (waiter.imageKey === HOST_TTY_IMAGE_KEY) return HOST_TTY_CALLER
    if (!this.host.resolveCaller) return waiter.caller
    const current = this.host.resolveCaller(waiter.imageKey)
    if (!current) return undefined
    if (!current.forkChild || !waiter.caller.forkChild) return current
    return {
      ...current,
      forkChildSigttinSuppressed: waiter.caller.forkChildSigttinSuppressed === true,
      forkChildSigttinHandled: waiter.caller.forkChildSigttinHandled === true,
      forkChildSigttouSuppressed: waiter.caller.forkChildSigttouSuppressed === true,
      forkChildSigttouHandled: waiter.caller.forkChildSigttouHandled === true,
    }
  }

  private checkWaiterAccess(check: () => void): number {
    try {
      check()
      return 0
    } catch (error) {
      return error instanceof ProcessError ? error.errno : EIO
    }
  }

  private dropOrFailWaiter(waiter: ParkedWaiter, errno?: number): "removed" {
    this.clearWaiterTimer(waiter)
    waiter.settled = true
    if (errno !== undefined && waiter.park.tryClaim()) {
      waiter.park.complete(-errno)
    }
    return "removed"
  }

  private checkParkedWaiterStopOrInterrupt(
    pair: TtyPair,
    waiter: ParkedWaiter,
    current: TtyCaller,
  ): "waiting" | "removed" | undefined {
    if (current.imageKey === HOST_TTY_IMAGE_KEY) return undefined
    if (this.host.isCallerStopped?.(current)) return "waiting"
    if (waiter.interrupted || this.host.isCallerInterrupted?.(current)) {
      if (waiter.kind === TtyWaiterKind.READ) return this.interruptRead(pair, waiter)
      return this.dropOrFailWaiter(waiter, EINTR)
    }
    return undefined
  }

  private tryAdvanceSetter(pair: TtyPair, waiter: SetterWaiter): "removed" | "waiting" {
    const current = this.resolveWaiterCaller(waiter)
    if (!current) return this.dropOrFailWaiter(waiter)
    const guard = this.checkParkedWaiterStopOrInterrupt(pair, waiter, current)
    if (guard) return guard
    const accessErr = this.checkWaiterAccess(() =>
      this.checkMutateAuthorization(current, { pair, role: waiter.role }),
    )
    if (accessErr !== 0) return this.dropOrFailWaiter(waiter, accessErr)
    if (setterMustWait(pair.waiters, waiter)) return "waiting"
    if (!waiter.park.tryClaim()) return this.dropOrFailWaiter(waiter)
    waiter.settled = true
    const signals = this.applyTermiosDirect(pair, waiter.termios, waiter.flushInput)
    this.deliverDisciplineSignals(pair, signals)
    pair.replies.add(waiter.park, 0)
    return "removed"
  }

  private tryAdvanceWrite(pair: TtyPair, waiter: WriteWaiter): "removed" | "waiting" {
    const current = this.resolveWaiterCaller(waiter)
    if (!current) return this.dropOrFailWaiter(waiter)
    const guard = this.checkParkedWaiterStopOrInterrupt(pair, waiter, current)
    if (guard) return guard
    if (waiter.role === TtyRole.SLAVE) {
      const accessErr = this.checkWaiterAccess(() => this.checkBackgroundWrite(current, pair))
      if (accessErr !== 0) return this.dropOrFailWaiter(waiter, accessErr)
    }
    if (!pair.discipline.masterOpen) return this.dropOrFailWaiter(waiter, EIO)
    const hasSpace =
      waiter.role === TtyRole.MASTER
        ? pair.discipline.masterIngress.space > 0
        : pair.discipline.canWriteSlave(waiter.bytes[0]!)
    if (!hasSpace) return "waiting"
    if (!waiter.park.tryClaim()) return this.dropOrFailWaiter(waiter)
    waiter.settled = true
    const outcome = this.tryWrite(pair, waiter.role, waiter.bytes)
    if (outcome.eio) {
      waiter.park.complete(-EIO)
      return "removed"
    }
    this.deliverDisciplineSignals(pair, outcome.signals)
    pair.replies.add(waiter.park, outcome.consumed)
    return "removed"
  }

  /** Background checks can send SIGTTIN. Claim the lane before delivering it so a
   * concurrent withdrawal cannot win as well and deliver the signal again on retry. */
  private interruptRead(pair: TtyPair, waiter: ReadWaiter, background?: TtyCaller): "removed" {
    if (!waiter.park.tryClaim()) return this.withdrawWaiter(pair, waiter)
    this.clearWaiterTimer(waiter)
    waiter.settled = true
    const errno = background
      ? this.checkWaiterAccess(() => this.checkBackgroundRead(background, pair))
      : EINTR
    if (errno === EINTR || errno === TTY_JOB_CONTROL_RETRY_ERRNO) this.sleeps.withdraw(pair, waiter)
    waiter.park.complete(-errno)
    return "removed"
  }

  private tryAdvanceRead(pair: TtyPair, waiter: ReadWaiter): "removed" | "waiting" {
    const current = this.resolveWaiterCaller(waiter)
    if (!current) return this.dropOrFailWaiter(waiter)
    const guard = this.checkParkedWaiterStopOrInterrupt(pair, waiter, current)
    if (guard) return guard
    if (waiter.role === TtyRole.SLAVE && this.isBackgroundOnCtty(current, pair))
      return this.interruptRead(pair, waiter, current)
    this.reconcileReadTimer(pair, waiter)
    if (!this.isReadWaiterReady(pair, waiter)) {
      this.armReadTimerIfNeeded(pair, waiter)
      return "waiting"
    }
    if (!waiter.park.tryClaim()) return this.withdrawWaiter(pair, waiter)
    this.clearWaiterTimer(waiter)
    waiter.settled = true
    const outcome = this.readForWaiter(pair.discipline, waiter)
    if (outcome.kind === "eio") {
      waiter.park.complete(waiter.keepOpenOnSlaveHup ? 0 : -EIO)
      return "removed"
    }
    if (outcome.kind === "data") {
      this.deliverDisciplineSignals(pair, outcome.signals)
      pair.replies.add(waiter.park, outcome.bytes.byteLength, outcome.bytes)
      return "removed"
    }
    waiter.park.complete(-EAGAIN)
    return "removed"
  }

  private reconcileReadTimer(pair: TtyPair, waiter: ReadWaiter): void {
    if (waiter.role !== TtyRole.SLAVE) return
    const before = waiter.timing.deadlineNs
    waiter.timing.update(pair.discipline, this.now)
    if (before === waiter.timing.deadlineNs) return
    this.clearWaiterTimer(waiter)
    waiter.timerExpired = false
  }

  private readForWaiter(discipline: TtyDiscipline, waiter: ReadWaiter): TtyReadOutcome {
    if (waiter.role === TtyRole.MASTER) return discipline.readMaster(waiter.maxBytes)
    return discipline.readParkedSlave(waiter.maxBytes, waiter.timerExpired)
  }

  private isReadWaiterReady(pair: TtyPair, waiter: ReadWaiter): boolean {
    const d = pair.discipline
    if (waiter.role === TtyRole.MASTER) {
      if (waiter.keepOpenOnSlaveHup) return d.pendingOutputBytes > 0 || !d.masterOpen
      return d.pendingOutputBytes > 0 || !d.masterOpen || (d.hadSlave && d.slaveHolds === 0)
    }
    return d.parkedSlaveReady(waiter.maxBytes, waiter.timerExpired)
  }

  private armReadTimerIfNeeded(pair: TtyPair, waiter: ReadWaiter): void {
    const deadline = waiter.timing.deadlineNs
    if (deadline === undefined || waiter.timer !== undefined || waiter.timerExpired) return
    const delay = Math.max(0, Math.ceil(Number(deadline - this.now()) / NS_PER_MS))
    const setTimer = this.host.setTimeout ?? ((cb: () => void, ms: number) => setTimeout(cb, ms))
    const timer = setTimer(() => {
      if (waiter.settled || waiter.timer !== timer) return
      waiter.timer = undefined
      waiter.timerExpired = true
      this.wakeWaiters(pair)
      this.publish(pair)
    }, delay)
    waiter.timer = timer
  }

  private clearWaiterTimer(waiter: TtyWaiter): void {
    if (waiter.kind !== TtyWaiterKind.READ || waiter.timer === undefined) return
    const clearTimer =
      this.host.clearTimeout ??
      ((handle: ReturnType<typeof setTimeout>) => {
        clearTimeout(handle)
      })
    clearTimer(waiter.timer)
    waiter.timer = undefined
  }

  private cancelWaitersForImage(pair: TtyPair, imageKey: number): void {
    let removed = false
    for (let i = pair.waiters.length - 1; i >= 0; i--) {
      const waiter = pair.waiters[i]!
      if (!isParked(waiter) || waiter.imageKey !== imageKey) continue
      this.clearWaiterTimer(waiter)
      waiter.settled = true
      removed = true
      if (!pair.wakingWaiters) pair.waiters.splice(i, 1)
    }
    if (removed) this.wakeSetters(pair)
  }

  private addHoldRecord(holder: number, endpointId: number): void {
    let holds = this.holds.get(holder)
    if (!holds) {
      holds = new Map<number, number>()
      this.holds.set(holder, holds)
    }
    holds.set(endpointId, (holds.get(endpointId) ?? 0) + 1)
  }

  private retainEndpointRef(pair: TtyPair, role: TtyRole): void {
    if (role === TtyRole.MASTER) {
      pair.masterHolds++
      return
    }
    pair.slaveHolds++
    pair.discipline.hadSlave = true
    pair.discipline.slaveHolds = pair.slaveHolds
  }

  private addHold(holder: number, pair: TtyPair, role: TtyRole, endpointId: number): void {
    this.addHoldRecord(holder, endpointId)
    this.retainEndpointRef(pair, role)
  }

  private releaseEndpointRef(pair: TtyPair, role: TtyRole): void {
    if (role === TtyRole.MASTER) {
      pair.masterHolds = Math.max(0, pair.masterHolds - 1)
      if (pair.masterHolds === 0 && pair.discipline.masterOpen) {
        this.handleMasterLastClose(pair)
      }
    } else {
      pair.slaveHolds = Math.max(0, pair.slaveHolds - 1)
      pair.discipline.slaveHolds = pair.slaveHolds
      this.wakeWaiters(pair)
      this.publish(pair)
    }
    this.maybeDestroyPair(pair)
  }

  private handleMasterLastClose(pair: TtyPair): void {
    pair.openable = false
    pair.pendingHostAttach = false
    pair.closingMaster = true
    pair.discipline.onMasterClose()
    const prevSid = pair.sid
    const prevFg = pair.foregroundPgid
    this.detachSessionFromPair(pair)
    if (prevSid > 0) {
      if (prevFg > 0) this.hungUpForeground.set(prevSid, prevFg)
      this.host.signalSessionLeader(prevSid, Signal.SIGHUP)
      this.host.signalSessionLeader(prevSid, Signal.SIGCONT)
    }
    // The last bytes go first to the reads that input woke, then to those that still wait, and only
    // then to those that a signal or a move to the background ended.
    for (const waiter of pair.waiters) if (isPromised(waiter)) trackRead(waiter, this.now)
    this.wakeWaiters(pair)
    for (const waiter of pair.waiters)
      if (waiter.kind === TtyWaiterKind.RESUMING_READ) trackRead(waiter, this.now)
    pair.discipline.discardSlaveInput()
    pair.closingMaster = false
    this.publish(pair)
  }

  private maybeDestroyPair(pair: TtyPair): void {
    if (pair.masterHolds > 0 || pair.slaveHolds > 0 || pair.transferHolds > 0) return
    if (this.slots[pair.slot] !== pair) return
    for (const waiter of pair.waiters) {
      if (!isParked(waiter)) continue
      this.clearWaiterTimer(waiter)
      if (!waiter.settled && waiter.park.tryClaim()) {
        waiter.settled = true
        waiter.park.complete(
          waiter.kind === TtyWaiterKind.READ && waiter.keepOpenOnSlaveHup ? 0 : -EIO,
        )
      }
    }
    pair.waiters.length = 0
    pair.discipline.clearAll()
    this.endpoints.delete(pair.masterEndpointId)
    this.endpoints.delete(pair.slaveEndpointId)
    this.slots[pair.slot] = undefined
    this.publishCleared(pair)
  }

  private requireHeldEndpoint(holder: number, endpointId: number): EndpointLookup {
    const count = this.holds.get(holder)?.get(endpointId)
    if (!count) throw fail(EBADF, "process does not hold TTY endpoint")
    const entry = this.endpoints.get(endpointId)
    if (!entry) throw fail(EBADF, "TTY endpoint is no longer live")
    return entry
  }

  private findFreeSlot(): number {
    for (let i = 0; i < this.slots.length; i++) {
      if (!this.slots[i] && this.generations[i]! < MAX_TTY_GENERATION) return i
    }
    if (this.slots.length < this.capacity && this.initialGeneration < MAX_TTY_GENERATION) {
      this.slots.push(undefined)
      this.generations.push(this.initialGeneration)
      return this.slots.length - 1
    }
    return -1
  }

  private publish(pair: TtyPair): void {
    if (this.slots[pair.slot] !== pair) return pair.replies.complete()
    const termiosApplied = pair.termiosApplied
    pair.termiosApplied = false
    this.writer.publish(pair.slot, {
      termiosApplied,
      generation: pair.generation,
      live: true,
      openable: pair.openable,
      locked: pair.locked,
      uid: pair.uid,
      mode: pair.mode,
      master: pair.discipline.masterReadiness(),
      slave: pair.discipline.slaveReadiness(),
      masterIngressSpace: pair.discipline.masterIngress.space,
      slaveReadsNeverWait: pair.discipline.slaveReadsNeverWait,
      slaveWriteRoom: pair.discipline.slaveWriteRoom,
      masterArrivals: pair.discipline.outputArrived,
      slaveArrivals: pair.discipline.inputEpoch,
      masterEndpointId: pair.masterEndpointId,
      slaveEndpointId: pair.slaveEndpointId,
    })
    pair.replies.complete()
  }

  private publishCleared(pair: TtyPair): void {
    const dead = { readable: true, writable: false, hangup: true, nbytes: 0 }
    this.writer.publish(pair.slot, {
      generation: pair.generation,
      live: false,
      openable: false,
      locked: true,
      uid: 0,
      mode: 0,
      master: dead,
      slave: dead,
      masterIngressSpace: 0,
      masterEndpointId: 0,
      slaveEndpointId: 0,
    })
    pair.replies.complete()
  }
}
