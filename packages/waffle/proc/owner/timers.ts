import { CLOCK_MONOTONIC, CLOCK_REALTIME, nowNs } from "../../core/wasi/constants.js"
import {
  computePeriodicAdvance,
  nextChunkDelayMs,
  NS_PER_SEC,
  NS_PER_US,
  nsToTimespec,
  US_PER_SEC,
  validateTimespecNs,
} from "../../core/wasi/timer-math.js"
import { controlLoad, controlNotify, controlStore } from "../control.js"
import {
  directoryLogicalMembers,
  directoryState,
  isCollectedProcess,
  wakeDirectory,
} from "../directory.js"
import { claimOutcome, readOutcome } from "../outcome.js"
import {
  checkedSignalNumber,
  isCatchableSignal,
  publishSignal,
  STOP_SIGNALS,
  stopsByDefault,
  armSignalHint,
  wakeParkWord,
  SignalAction,
} from "../signals.js"
import { ProcessExitKind, ProcessErrno, ProcessError, Signal } from "../types.js"
import {
  DELAYTIMER_MAX,
  encodeClaimQueuedSignalReply,
  encodeItimerspecReply,
  encodeItimervalReply,
  ItimerWhich,
  MAX_HOST_TIMEOUT_MS,
  MAX_POSIX_TIMERS,
  TIMER_ABSTIME,
  TIMER_DEFAULT_SIVAL_FLAG,
  TimerClock,
  TimerNotify,
  TimerOwnerRequestKind,
  SiCode,
  type ClaimedSignalInfo,
  type DecodedTimerOwnerRequest,
  type RawItimerspec,
  type RawItimerval,
} from "./timer-codec.js"
import type { OwnerImage, OwnerRoot } from "./spawn.js"
import { isProtectedInit } from "../directory/boot-state.js"
import {
  holdStoppedDefault,
  claimRoutedSignal,
  routeProcessSignals,
} from "./thread-signals/shared.ts"
import type { PendingSignals, TimerExpiry } from "./thread-signals/store.ts"
import {
  claimFatalForLogical,
  discardLogicalPending,
  isOrphanedProcessGroupLive,
  requestLogicalStop,
  resumeLogicalStop,
} from "./stop.js"

type DirectoryProcess = ReturnType<typeof directoryState>

export { MAX_HOST_TIMEOUT_MS }
/**
 * What a timer reads once its deadline has passed but the owner has not yet processed the
 * expiration, as Linux does (`itimer_get_remtime`, `common_timer_get`).
 */
const UNPUBLISHED_EXPIRY_NS = 1n
const EMPTY_TIMER_REPLY = new Uint8Array(0)

export type TimerHandle = ReturnType<typeof setTimeout>

export interface TimerClockHooks {
  readonly nowNs: (clockId: number) => bigint
  readonly setTimer: (cb: () => void, ms: number) => TimerHandle
  readonly clearTimer: (handle: TimerHandle) => void
}

export interface TimerDeliveryCallbacks {
  readonly onFatal?: (root: OwnerRoot, fatalPids: readonly number[], signal: number) => void
  /** A timer's `SIGCONT` ended a job stop. An ignored `SIGCONT` publishes no signal. */
  readonly onResume?: (root: OwnerRoot) => void
}

const defaultClockHooks: TimerClockHooks = {
  nowNs: (clockId) => nowNs(clockId === TimerClock.REALTIME ? CLOCK_REALTIME : CLOCK_MONOTONIC),
  setTimer: (cb, ms) => setTimeout(cb, ms),
  clearTimer: (handle) => clearTimeout(handle),
}

interface RealTimerEntry {
  deadlineNs: bigint
  intervalNs: bigint
  armGen: number
  handle: TimerHandle | null
}

interface PosixTimerEntry {
  readonly id: number
  readonly clockId: number
  readonly notify: number
  readonly signo: number
  /** The signal's siginfo, which the pending store holds while the signal is pending. */
  readonly expiry: TimerExpiry
  armed: boolean
  deadlineNs: bigint
  intervalNs: bigint
  armGen: number
  handle: TimerHandle | null
}

interface ProcessTimerState {
  execGen: number
  nextTimerId: number
  realTimer: RealTimerEntry | null
  readonly posixTimers: Map<number, PosixTimerEntry>
}

function saturateAdd(current: number, delta: number): number {
  const sum = current + delta
  return sum > DELAYTIMER_MAX ? DELAYTIMER_MAX : sum
}

function rowUnexited(row: DirectoryProcess): boolean {
  try {
    return readOutcome(row.signals.outcome) === null
  } catch (error) {
    if (isCollectedProcess(error)) return false
    throw error
  }
}

function wakeProcessParks(root: OwnerRoot, pid: number): void {
  const parks = root.imageParks?.get(pid)
  if (!parks) return
  for (const park of parks) wakeParkWord(park)
}

function notifyHandledRow(root: OwnerRoot, row: DirectoryProcess, signal: number): void {
  try {
    if (readOutcome(row.signals.outcome) !== null) return
    armSignalHint(row.signals.interrupt, signal)
    controlNotify(row.signals.interrupt, 0)
    wakeProcessParks(root, row.pid)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

function notifyFatalRows(
  root: OwnerRoot,
  liveRows: readonly DirectoryProcess[],
  signal: number,
): void {
  for (let i = 0; i < liveRows.length; i++) {
    const row = liveRows[i]!
    try {
      controlStore(row.signals.interrupt, 0, signal)
      controlNotify(row.signals.interrupt, 0)
      if (row.signals.jobStop) controlNotify(row.signals.jobStop, 0)
      wakeProcessParks(root, row.pid)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
}

function liveRowsForLogical(root: OwnerRoot, logicalPid: number): DirectoryProcess[] {
  const members = directoryLogicalMembers(root.directory, logicalPid)
  const leaders: DirectoryProcess[] = []
  const siblings: DirectoryProcess[] = []
  for (let i = 0; i < members.length; i++) {
    const row = members[i]!
    if (!rowUnexited(row)) continue
    if (row.processKind === "process") leaders.push(row)
    else siblings.push(row)
  }
  return leaders.concat(siblings)
}

/**
 * Remaining time on an armed timer. The deadline can pass before the owner's host timeout runs;
 * until then a signal-publishing timer reads `UNPUBLISHED_EXPIRY_NS`, and a periodic timer that
 * publishes nothing reads the time to its next period.
 */
function armedRemainingNs(
  deadlineNs: bigint,
  intervalNs: bigint,
  now: bigint,
  publishes: boolean,
): bigint {
  if (deadlineNs > now) return deadlineNs - now
  if (publishes) return UNPUBLISHED_EXPIRY_NS
  if (intervalNs === 0n) return 0n
  return intervalNs - ((now - deadlineNs) % intervalNs)
}

function nsToTimeval(ns: bigint): { readonly sec: bigint; readonly usec: bigint } {
  if (ns <= 0n) return { sec: 0n, usec: 0n }
  const totalUs = (ns + NS_PER_US - 1n) / NS_PER_US
  return { sec: totalUs / US_PER_SEC, usec: totalUs % US_PER_SEC }
}

function validateTimeval(sec: bigint, usec: bigint): bigint {
  if (sec < 0n || usec < 0n || usec >= US_PER_SEC) {
    throw new ProcessError(ProcessErrno.INVAL, "invalid timeval")
  }
  return sec * NS_PER_SEC + usec * NS_PER_US
}

function validateTimespec(sec: bigint, nsec: number): bigint {
  const ns = validateTimespecNs(sec, nsec)
  if (ns === null) throw new ProcessError(ProcessErrno.INVAL, "invalid timespec")
  return ns
}

function validateItimerWhich(which: number): void {
  if (which === ItimerWhich.REAL) return
  if (which === ItimerWhich.VIRTUAL || which === ItimerWhich.PROF) {
    throw new ProcessError(ProcessErrno.NOTSUP, "unsupported interval timer")
  }
  throw new ProcessError(ProcessErrno.INVAL, "invalid interval timer")
}

function checkValidClock(clockId: number): number {
  if (clockId === TimerClock.REALTIME || clockId === TimerClock.MONOTONIC) return clockId
  throw new ProcessError(ProcessErrno.INVAL, "invalid timer clock")
}

function allocateTimerId(proc: ProcessTimerState): number {
  for (let attempts = 0; attempts < MAX_POSIX_TIMERS + 1; attempts++) {
    const candidate = proc.nextTimerId
    proc.nextTimerId = candidate >= 0x7fffffff ? 1 : candidate + 1
    if (!proc.posixTimers.has(candidate)) return candidate
  }
  throw new ProcessError(ProcessErrno.AGAIN, "no free timer id")
}

/**
 * ProcessOwner-serialized timer subsystem owning `ITIMER_REAL` and POSIX `timer_create` timers
 * for one `OwnerRoot`. A POSIX timer's expiry becomes pending in the root's `PendingSignals`.
 * Every JS timeout callback validates `disposed`, `armGen`, and `execGen`.
 */
export class OwnerTimerStore {
  private readonly processes = new Map<number, ProcessTimerState>()
  private disposed = false
  private readonly clock: TimerClockHooks
  private readonly callbacks: TimerDeliveryCallbacks

  constructor(
    private readonly getRoot: () => OwnerRoot | undefined,
    private readonly pending: PendingSignals,
    callbacks: TimerDeliveryCallbacks = {},
    clock: TimerClockHooks = defaultClockHooks,
  ) {
    this.callbacks = callbacks
    this.clock = clock
  }

  private getOrCreate(logicalPid: number): ProcessTimerState {
    let proc = this.processes.get(logicalPid)
    if (!proc) {
      proc = {
        execGen: 1,
        nextTimerId: 1,
        realTimer: null,
        posixTimers: new Map(),
      }
      this.processes.set(logicalPid, proc)
    }
    return proc
  }

  private cancelHandle(handle: TimerHandle | null): null {
    if (handle !== null) this.clock.clearTimer(handle)
    return null
  }

  private snapshotRealTimer(proc: ProcessTimerState | undefined): RawItimerval {
    const rt = proc?.realTimer
    if (!rt) {
      return { intervalSec: 0n, intervalUsec: 0n, valueSec: 0n, valueUsec: 0n }
    }
    const now = this.clock.nowNs(TimerClock.MONOTONIC)
    const val = nsToTimeval(armedRemainingNs(rt.deadlineNs, rt.intervalNs, now, true))
    const iv = nsToTimeval(rt.intervalNs)
    return {
      intervalSec: iv.sec,
      intervalUsec: iv.usec,
      valueSec: val.sec,
      valueUsec: val.usec,
    }
  }

  itimerGet(logicalPid: number, which: number): RawItimerval {
    validateItimerWhich(which)
    return this.snapshotRealTimer(this.processes.get(logicalPid))
  }

  itimerSet(logicalPid: number, which: number, next: RawItimerval): RawItimerval {
    validateItimerWhich(which)
    const valueNs = validateTimeval(next.valueSec, next.valueUsec)
    const intervalNs = validateTimeval(next.intervalSec, next.intervalUsec)
    const proc = this.getOrCreate(logicalPid)
    const previous = this.snapshotRealTimer(proc)
    if (proc.realTimer) {
      proc.realTimer.armGen++
      proc.realTimer.handle = this.cancelHandle(proc.realTimer.handle)
      proc.realTimer = null
    }
    if (valueNs === 0n) {
      this.pruneEmpty(logicalPid, proc)
      return previous
    }
    const now = this.clock.nowNs(TimerClock.MONOTONIC)
    const entry: RealTimerEntry = {
      deadlineNs: now + valueNs,
      intervalNs,
      armGen: 1,
      handle: null,
    }
    proc.realTimer = entry
    this.scheduleRealTimer(logicalPid, proc, entry)
    return previous
  }

  private scheduleRealTimer(
    logicalPid: number,
    proc: ProcessTimerState,
    entry: RealTimerEntry,
  ): void {
    if (this.disposed) return
    entry.handle = this.cancelHandle(entry.handle)
    const now = this.clock.nowNs(TimerClock.MONOTONIC)
    const delayMs = nextChunkDelayMs(entry.deadlineNs - now, MAX_HOST_TIMEOUT_MS)
    const armGen = entry.armGen
    const execGen = proc.execGen
    entry.handle = this.clock.setTimer(() => {
      if (this.disposed) return
      if (this.processes.get(logicalPid) !== proc) return
      if (proc.realTimer !== entry || entry.armGen !== armGen || proc.execGen !== execGen) return
      entry.handle = null
      const firedNow = this.clock.nowNs(TimerClock.MONOTONIC)
      if (firedNow < entry.deadlineNs) {
        this.scheduleRealTimer(logicalPid, proc, entry)
        return
      }
      this.fireRealTimer(logicalPid, proc, entry, firedNow)
    }, delayMs)
  }

  private fireRealTimer(
    logicalPid: number,
    proc: ProcessTimerState,
    entry: RealTimerEntry,
    now: bigint,
  ): void {
    const root = this.getRoot()
    if (!root) {
      this.cancelProcessTimers(logicalPid)
      return
    }
    const liveRows = liveRowsForLogical(root, logicalPid)
    if (liveRows.length === 0) {
      this.cancelProcessTimers(logicalPid)
      return
    }
    if (entry.intervalNs > 0n) {
      const advanced = computePeriodicAdvance(entry.deadlineNs, entry.intervalNs, now)
      entry.deadlineNs = advanced.nextDeadlineNs
      this.scheduleRealTimer(logicalPid, proc, entry)
    } else {
      proc.realTimer = null
    }
    this.deliverStandardAlrm(root, logicalPid, liveRows)
  }

  private deliverStandardAlrm(
    root: OwnerRoot,
    logicalPid: number,
    liveRows: readonly DirectoryProcess[],
  ): number {
    const target = liveRows[0]!
    if (target.processKind === "thread") return 0
    const action = holdStoppedDefault(root, target, Signal.SIGALRM)
      ? SignalAction.BLOCKED
      : publishSignal(target.signals.signalState, Signal.SIGALRM)
    if (action === SignalAction.SEALED) {
      this.cancelProcessTimers(logicalPid)
      return 0
    }
    if (action === SignalAction.DEFAULT) {
      if (isProtectedInit(root, logicalPid)) return 0
      const fatalPids = claimFatalForLogical(root, target, liveRows, Signal.SIGALRM)
      this.cancelProcessTimers(logicalPid)
      notifyFatalRows(root, liveRows, Signal.SIGALRM)
      wakeDirectory(root.directory)
      if (fatalPids.length > 0) this.callbacks.onFatal?.(root, fatalPids, Signal.SIGALRM)
      return Signal.SIGALRM
    }
    if (action === SignalAction.HANDLED) {
      notifyHandledRow(root, target, Signal.SIGALRM)
      wakeDirectory(root.directory)
      root.onSignalPublished?.(target.pid, Signal.SIGALRM)
    } else if (action === SignalAction.BLOCKED) {
      wakeProcessParks(root, target.pid)
      wakeDirectory(root.directory)
      root.onSignalPublished?.(target.pid, Signal.SIGALRM)
    }
    return 0
  }

  timerCreate(
    logicalPid: number,
    clockId: number,
    notify: number,
    signo: number,
    sivalLo: number,
    sivalHi: number,
  ): number {
    const checkedClock = checkValidClock(clockId)
    const defaultSival = (notify & TIMER_DEFAULT_SIVAL_FLAG) !== 0
    const baseNotify = notify & ~TIMER_DEFAULT_SIVAL_FLAG
    if (baseNotify === TimerNotify.THREAD || baseNotify === TimerNotify.THREAD_ID) {
      throw new ProcessError(ProcessErrno.NOTSUP, "SIGEV_THREAD is not supported")
    }
    if (baseNotify !== TimerNotify.SIGNAL && baseNotify !== TimerNotify.NONE) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid sigev_notify")
    }
    const checkedSig = baseNotify === TimerNotify.SIGNAL ? checkedSignalNumber(signo) : 0
    const proc = this.getOrCreate(logicalPid)
    if (proc.posixTimers.size >= MAX_POSIX_TIMERS) {
      throw new ProcessError(ProcessErrno.AGAIN, "per-process POSIX timer limit reached")
    }
    const id = allocateTimerId(proc)
    const entry: PosixTimerEntry = {
      id,
      clockId: checkedClock,
      notify: baseNotify,
      signo: checkedSig,
      expiry: {
        code: SiCode.SI_TIMER,
        timerId: id,
        sivalLo: defaultSival ? id >>> 0 : sivalLo >>> 0,
        sivalHi: defaultSival ? 0 : sivalHi >>> 0,
        overrun: 0,
        claimedOverrun: 0,
      },
      armed: false,
      deadlineNs: 0n,
      intervalNs: 0n,
      armGen: 0,
      handle: null,
    }
    proc.posixTimers.set(id, entry)
    return id
  }

  private getTimer(
    logicalPid: number,
    timerId: number,
  ): {
    readonly proc: ProcessTimerState
    readonly entry: PosixTimerEntry
  } {
    const proc = this.processes.get(logicalPid)
    const entry = proc?.posixTimers.get(timerId)
    if (!proc || !entry) throw new ProcessError(ProcessErrno.INVAL, "unknown timer id")
    return { proc, entry }
  }

  private snapshotPosixTimer(entry: PosixTimerEntry): RawItimerspec {
    if (!entry.armed) {
      return { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 }
    }
    const now = this.clock.nowNs(entry.clockId)
    const publishes = entry.notify !== TimerNotify.NONE
    const val = nsToTimespec(armedRemainingNs(entry.deadlineNs, entry.intervalNs, now, publishes))
    const iv = nsToTimespec(entry.intervalNs)
    return {
      intervalSec: iv.sec,
      intervalNsec: iv.nsec,
      valueSec: val.sec,
      valueNsec: val.nsec,
    }
  }

  timerGettime(logicalPid: number, timerId: number): RawItimerspec {
    const { entry } = this.getTimer(logicalPid, timerId)
    return this.snapshotPosixTimer(entry)
  }

  timerGetoverrun(logicalPid: number, timerId: number): number {
    const { entry } = this.getTimer(logicalPid, timerId)
    return entry.expiry.claimedOverrun
  }

  timerSettime(
    logicalPid: number,
    timerId: number,
    flags: number,
    next: RawItimerspec,
  ): RawItimerspec {
    if ((flags & ~TIMER_ABSTIME) !== 0) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid timer_settime flags")
    }
    const valueNs = validateTimespec(next.valueSec, next.valueNsec)
    const intervalNs = validateTimespec(next.intervalSec, next.intervalNsec)
    const { proc, entry } = this.getTimer(logicalPid, timerId)
    const previous = this.snapshotPosixTimer(entry)
    entry.armGen++
    entry.handle = this.cancelHandle(entry.handle)
    this.dropExpiry(logicalPid, entry)
    entry.expiry.overrun = 0
    entry.expiry.claimedOverrun = 0
    if (valueNs === 0n) {
      entry.armed = false
      entry.deadlineNs = 0n
      entry.intervalNs = 0n
      return previous
    }
    const deadlineNs =
      (flags & TIMER_ABSTIME) !== 0 ? valueNs : this.clock.nowNs(entry.clockId) + valueNs
    entry.armed = true
    entry.deadlineNs = deadlineNs
    entry.intervalNs = intervalNs
    this.schedulePosixTimer(logicalPid, proc, entry)
    return previous
  }

  timerDelete(logicalPid: number, timerId: number): void {
    const { proc, entry } = this.getTimer(logicalPid, timerId)
    entry.armGen++
    entry.handle = this.cancelHandle(entry.handle)
    entry.armed = false
    proc.posixTimers.delete(timerId)
    this.dropExpiry(logicalPid, entry)
    this.pruneEmpty(logicalPid, proc)
  }

  /**
   * Discard the signal of an expiry from before `timer_settime` or `timer_delete`, which Linux never
   * delivers. A secondary it was routed to loses its hint.
   */
  private dropExpiry(logicalPid: number, entry: PosixTimerEntry): void {
    if (!this.pending.holdsExpiry(logicalPid, entry.signo, entry.expiry)) return
    const root = this.getRoot()
    const leader = root && liveRowsForLogical(root, logicalPid)[0]
    if (!leader || leader.processKind === "thread") return
    try {
      this.pending.dropExpiry(leader, entry.signo, entry.expiry)
      routeProcessSignals(root, leader)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }

  private schedulePosixTimer(
    logicalPid: number,
    proc: ProcessTimerState,
    entry: PosixTimerEntry,
  ): void {
    if (this.disposed) return
    entry.handle = this.cancelHandle(entry.handle)
    const now = this.clock.nowNs(entry.clockId)
    const delayMs = nextChunkDelayMs(entry.deadlineNs - now, MAX_HOST_TIMEOUT_MS)
    const armGen = entry.armGen
    const execGen = proc.execGen
    entry.handle = this.clock.setTimer(() => {
      if (this.disposed) return
      if (this.processes.get(logicalPid) !== proc) return
      if (proc.posixTimers.get(entry.id) !== entry) return
      if (!entry.armed || entry.armGen !== armGen || proc.execGen !== execGen) return
      entry.handle = null
      const firedNow = this.clock.nowNs(entry.clockId)
      if (firedNow < entry.deadlineNs) {
        this.schedulePosixTimer(logicalPid, proc, entry)
        return
      }
      this.firePosixTimer(logicalPid, proc, entry, firedNow)
    }, delayMs)
  }

  private advancePosixTimerOnFire(
    logicalPid: number,
    proc: ProcessTimerState,
    entry: PosixTimerEntry,
    now: bigint,
  ): number {
    if (entry.intervalNs <= 0n) {
      entry.armed = false
      entry.deadlineNs = 0n
      return 0
    }
    const advanced = computePeriodicAdvance(entry.deadlineNs, entry.intervalNs, now)
    entry.deadlineNs = advanced.nextDeadlineNs
    this.schedulePosixTimer(logicalPid, proc, entry)
    return advanced.extraTicks > BigInt(DELAYTIMER_MAX)
      ? DELAYTIMER_MAX
      : Number(advanced.extraTicks)
  }

  private resume(root: OwnerRoot, logicalPid: number, liveRows: readonly DirectoryProcess[]): void {
    if (resumeLogicalStop(root, logicalPid, liveRows)) this.callbacks.onResume?.(root)
  }

  private firePosixTimer(
    logicalPid: number,
    proc: ProcessTimerState,
    entry: PosixTimerEntry,
    now: bigint,
  ): void {
    const root = this.getRoot()
    if (!root) {
      this.cancelProcessTimers(logicalPid)
      return
    }
    const liveRows = liveRowsForLogical(root, logicalPid)
    if (liveRows.length === 0) {
      this.cancelProcessTimers(logicalPid)
      return
    }
    const missed = this.advancePosixTimerOnFire(logicalPid, proc, entry, now)
    if (entry.notify === TimerNotify.NONE) return
    const protectedInit = isProtectedInit(root, logicalPid)
    if (protectedInit && (entry.signo === Signal.SIGKILL || entry.signo === Signal.SIGSTOP)) {
      return
    }
    // Generation-time opposite job-control discard runs before publication regardless of mask/disposition.
    if (entry.signo === Signal.SIGCONT) {
      discardLogicalPending(root, STOP_SIGNALS, liveRows)
    } else if (stopsByDefault(entry.signo)) {
      discardLogicalPending(root, [Signal.SIGCONT], liveRows)
    }
    const { expiry } = entry
    if (this.pending.holdsExpiry(logicalPid, entry.signo, expiry)) {
      expiry.overrun = saturateAdd(expiry.overrun, 1 + missed)
      if (entry.signo === Signal.SIGCONT) this.resume(root, logicalPid, liveRows)
      return
    }
    const target = liveRows[0]!
    if (target.processKind === "thread" && isCatchableSignal(entry.signo)) {
      if (entry.signo === Signal.SIGCONT) this.resume(root, logicalPid, liveRows)
      return
    }
    // The store holds the expiry before SIGCONT clears jobStop, so a resumed guest finds it.
    expiry.overrun = missed
    const action = this.pending.publishExpiry(root, target, entry.signo, expiry)
    if (action === SignalAction.SEALED) {
      this.cancelProcessTimers(logicalPid)
      return
    }
    if (action === SignalAction.IGNORE) {
      // SIGCONT always resumes a stopped process at generation even when SIG_IGN or SIG_DFL.
      if (entry.signo === Signal.SIGCONT) this.resume(root, logicalPid, liveRows)
      return
    }
    if (action === SignalAction.DEFAULT) {
      if (protectedInit) return
      const fatalPids = claimFatalForLogical(root, target, liveRows, entry.signo)
      this.cancelProcessTimers(logicalPid)
      notifyFatalRows(root, liveRows, entry.signo)
      wakeDirectory(root.directory)
      if (fatalPids.length > 0) this.callbacks.onFatal?.(root, fatalPids, entry.signo)
      return
    }
    if (action === SignalAction.STOP) {
      if (protectedInit) return
      const sid = controlLoad(target.membership, 1)
      const pgid = controlLoad(target.membership, 0)
      if (
        entry.signo === Signal.SIGSTOP ||
        !isOrphanedProcessGroupLive(root.directory, sid, pgid)
      ) {
        requestLogicalStop(root, logicalPid, entry.signo, liveRows)
      }
      return
    }
    if (entry.signo === Signal.SIGCONT) {
      this.resume(root, logicalPid, liveRows)
    }
    if (action === SignalAction.HANDLED) {
      notifyHandledRow(root, target, entry.signo)
      wakeDirectory(root.directory)
    } else if (action === SignalAction.BLOCKED) {
      wakeProcessParks(root, target.pid)
      wakeDirectory(root.directory)
    }
    root.onSignalPublished?.(target.pid, entry.signo)
  }

  private clearAllPosixTimers(proc: ProcessTimerState): void {
    for (const entry of proc.posixTimers.values()) {
      entry.armGen++
      entry.handle = this.cancelHandle(entry.handle)
      entry.armed = false
    }
    proc.posixTimers.clear()
  }

  /**
   * Exec phase 1 (before `resetImageSignalsWithStop`): bump `execGen` and destroy all POSIX timers,
   * so a deleted timer can never fire on the new image. `PendingSignals.demoteForExec` drops what
   * they left pending.
   */
  clearPosixTimersOnExec(logicalPid: number): void {
    const proc = this.processes.get(logicalPid)
    if (!proc) return
    proc.execGen++
    this.clearAllPosixTimers(proc)
    if (proc.realTimer) {
      proc.realTimer.armGen++
      proc.realTimer.handle = this.cancelHandle(proc.realTimer.handle)
    } else {
      this.processes.delete(logicalPid)
    }
  }

  /**
   * Exec phase 2 (after `resetImageSignalsWithStop`): rebind a surviving `ITIMER_REAL` to the
   * new `execGen` with its existing absolute deadline and interval. Returns a fatal signal number
   * if an overdue `ITIMER_REAL` immediately terminated the new image.
   */
  rebindRealTimerOnExec(logicalPid: number, targetRow: DirectoryProcess): number {
    const proc = this.processes.get(logicalPid)
    const rt = proc?.realTimer
    if (!proc || !rt) return 0
    const now = this.clock.nowNs(TimerClock.MONOTONIC)
    if (now >= rt.deadlineNs) {
      if (rt.intervalNs > 0n) {
        const advanced = computePeriodicAdvance(rt.deadlineNs, rt.intervalNs, now)
        rt.deadlineNs = advanced.nextDeadlineNs
        this.scheduleRealTimer(logicalPid, proc, rt)
      } else {
        proc.realTimer = null
        this.pruneEmpty(logicalPid, proc)
      }
      const root = this.getRoot()
      const action =
        root && holdStoppedDefault(root, targetRow, Signal.SIGALRM)
          ? SignalAction.BLOCKED
          : publishSignal(targetRow.signals.signalState, Signal.SIGALRM)
      if (action === SignalAction.HANDLED || action === SignalAction.BLOCKED) {
        root?.onSignalPublished?.(targetRow.pid, Signal.SIGALRM)
      }
      if (action === SignalAction.DEFAULT) {
        if (root && isProtectedInit(root, logicalPid)) return 0
        const winner = claimOutcome(targetRow.signals.outcome, {
          kind: ProcessExitKind.SIGNALED,
          code: Signal.SIGALRM,
        })
        controlStore(targetRow.signals.interrupt, 0, Signal.SIGALRM)
        controlNotify(targetRow.signals.interrupt, 0)
        this.cancelProcessTimers(logicalPid)
        return winner.kind === ProcessExitKind.SIGNALED ? winner.code : 0
      }
      return 0
    }
    this.scheduleRealTimer(logicalPid, proc, rt)
    return 0
  }

  /** The process ended: cancel its timers and drop every signal pending on it. */
  cancelProcessTimers(logicalPid: number): void {
    this.pending.dropProcess(logicalPid)
    const proc = this.processes.get(logicalPid)
    if (!proc) return
    if (proc.realTimer) {
      proc.realTimer.armGen++
      proc.realTimer.handle = this.cancelHandle(proc.realTimer.handle)
      proc.realTimer = null
    }
    this.clearAllPosixTimers(proc)
    this.processes.delete(logicalPid)
  }

  reconcileDeadProcesses(liveLogicalPids: ReadonlySet<number>): void {
    for (const logicalPid of Array.from(this.processes.keys())) {
      if (!liveLogicalPids.has(logicalPid)) this.cancelProcessTimers(logicalPid)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const logicalPid of Array.from(this.processes.keys())) {
      this.cancelProcessTimers(logicalPid)
    }
    this.processes.clear()
  }

  get activeProcessCount(): number {
    return this.processes.size
  }

  private pruneEmpty(logicalPid: number, proc: ProcessTimerState): void {
    if (!proc.realTimer && proc.posixTimers.size === 0) this.processes.delete(logicalPid)
  }
}

export function createOwnerTimerStore(
  getRoot: () => OwnerRoot | undefined,
  pending: PendingSignals,
  callbacks?: TimerDeliveryCallbacks,
  clock?: TimerClockHooks,
): OwnerTimerStore {
  return new OwnerTimerStore(getRoot, pending, callbacks, clock)
}

/**
 * `CLAIM_QUEUED_SIGNAL`: a shared secondary claims the signal its hint named, from its own set or
 * from the process when it is that signal's receiver (`claimRoutedSignal`); its `sigtimedwait`
 * claims through `THREAD_SIGNAL_WAIT` instead. Any other image claims as its process's main thread.
 */
function claimQueued(
  pending: PendingSignals,
  image: OwnerImage,
  selfRow: DirectoryProcess,
  signo: number,
  allowBlocked: boolean,
): ClaimedSignalInfo | null {
  const signal = checkedSignalNumber(signo)
  const signals = image.threadSignals
  if (!signals) return pending.claim(selfRow, signal, allowBlocked)
  if (allowBlocked)
    throw new ProcessError(ProcessErrno.INVAL, "a thread waits through THREAD_SIGNAL_WAIT")
  const thread = { key: image.key, signals }
  return claimRoutedSignal(image.root, pending, thread, selfRow, signal) ?? null
}

/** Dispatch one owner-serialized timer request for `image`. Caller must already be verified live. */
export function serveTimerOwnerRequest(
  image: OwnerImage,
  frame: DecodedTimerOwnerRequest,
): { readonly result: number; readonly replyPayload?: Uint8Array } {
  const { timers, pendingSignals } = image.root
  if (!timers || !pendingSignals)
    throw new ProcessError(ProcessErrno.NOTSUP, "timer subsystem unavailable")
  const selfRow = directoryState(image.handle)
  if (
    controlLoad(selfRow.imageAdmission) !== image.generation ||
    readOutcome(selfRow.signals.outcome)
  ) {
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current")
  }
  const logicalPid = selfRow.processIdentity.pid
  switch (frame.kind) {
    case TimerOwnerRequestKind.ITIMER_GET:
      return {
        result: 0,
        replyPayload: encodeItimervalReply(timers.itimerGet(logicalPid, frame.which)),
      }
    case TimerOwnerRequestKind.ITIMER_SET:
      return {
        result: 0,
        replyPayload: encodeItimervalReply(timers.itimerSet(logicalPid, frame.which, frame.value)),
      }
    case TimerOwnerRequestKind.TIMER_CREATE:
      return {
        result: timers.timerCreate(
          logicalPid,
          frame.clockId,
          frame.notify,
          frame.signo,
          frame.sivalLo,
          frame.sivalHi,
        ),
      }
    case TimerOwnerRequestKind.TIMER_SETTIME:
      return {
        result: 0,
        replyPayload: encodeItimerspecReply(
          timers.timerSettime(logicalPid, frame.timerId, frame.flags, frame.value),
        ),
      }
    case TimerOwnerRequestKind.TIMER_GETTIME:
      return {
        result: 0,
        replyPayload: encodeItimerspecReply(timers.timerGettime(logicalPid, frame.timerId)),
      }
    case TimerOwnerRequestKind.TIMER_GETOVERRUN:
      return { result: timers.timerGetoverrun(logicalPid, frame.timerId) }
    case TimerOwnerRequestKind.TIMER_DELETE:
      timers.timerDelete(logicalPid, frame.timerId)
      return { result: 0 }
    case TimerOwnerRequestKind.CLAIM_QUEUED_SIGNAL: {
      const claimed = claimQueued(pendingSignals, image, selfRow, frame.signo, frame.allowBlocked)
      return claimed
        ? { result: 1, replyPayload: encodeClaimQueuedSignalReply(claimed) }
        : { result: 0, replyPayload: EMPTY_TIMER_REPLY }
    }
  }
}
