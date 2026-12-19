import { EAGAIN, EFAULT, EINTR, ENOSYS } from "../../core/control/errno.js"
import {
  RAW_SIGINFO_BYTES,
  RawSiginfoOffset,
  RestartClass,
  RestartError,
  runInterruptibleImport,
  RuntimeSigmaskFlags,
  RuntimeSignalFlags,
  RuntimeSignalMode,
  SIGSET_BYTES,
  SignalDispatchKind,
} from "../../core/control/signal-restart.js"
import { CLOCK_MONOTONIC, nowNs, type SupportedClock } from "../../core/wasi/constants.js"
import { NO_THREAD_SIGNAL } from "../../core/control/park-lane.ts"
import { type ControlCells, controlLoad, controlWait } from "../control.js"
import { unpackSigchldInfo } from "../directory/admission.js"
import {
  BigIntConstructor,
  dataViewGetBigInt64,
  dataViewGetBigUint64,
  dataViewGetInt32,
  dataViewSetBigUint64,
  dataViewSetInt32,
  dataViewSetUint32,
  ErrorConstructor,
  isInstance,
  NumberConstructor,
  objectFreeze,
} from "../intrinsics.ts"
import { readOutcome, waitStatus } from "../outcome.js"
import type { SignalDispatcher } from "./signal-dispatcher.js"
import {
  applySignalDisposition,
  blockedPendingSignals,
  CATCHABLE_SIGNALS_MASK,
  changeSignalMask,
  checkedSignalNumber,
  clearQueuedPendingBit,
  defaultSignalTerminates,
  deliverableSignalSet,
  fixedSignalMask,
  isCatchableSignal,
  isJobControlSignal,
  isLocalSignalScopeFor,
  JOB_CONTROL_SIGNALS_MASK,
  PendingSource,
  pendingSignalBits,
  processKillPending,
  requestSelfSignal,
  requestSignal,
  signalDisposition,
  signalMask,
  SignalMaskHow,
  SignalClaim,
  claimedSignalPending,
  stopsByDefault,
  takeMaskedPendingSignalWithInfo,
  SIGNAL_BLOCKED,
  takeSignalWithInfo,
  threadSignalHint,
  threadSignalSet,
  type SignalTransport,
  type SignalView,
  SignalAction,
  SignalDispositionOutcome,
} from "../signals.js"
import {
  isStandardClaim,
  MAX_HOST_TIMEOUT_MS,
  RAW_TIMESPEC_BYTES,
  SiCode,
  type ClaimedSignalInfo,
} from "../owner/timer-codec.js"
import type { ThreadSignalWaitClaim } from "../owner/thread-codec.ts"
import { MAIN_THREAD_ID } from "../directory/arbiter.js"
import { ProcessExitKind, ProcessErrno, ProcessError, Signal } from "../types.js"

export { RuntimeSignalMode }

const SIGNAL_IMPORT_NAMES = objectFreeze([
  "interrupted",
  "signal",
  "default_signal",
  "signal_mask",
  "signal_pending",
  "claim_signal",
  "sigsuspend",
  "sigtimedwait",
] as const)

export type SignalImportName = (typeof SIGNAL_IMPORT_NAMES)[number]

const SIGNO_BYTES = 4
const NS_PER_MS = 1_000_000n
const NS_PER_SEC = 1_000_000_000n
const MAX_HOST_TIMEOUT_MS_BIGINT = BigIntConstructor(MAX_HOST_TIMEOUT_MS)
const OWNER_BLOCK_SIGNALS_MASK =
  JOB_CONTROL_SIGNALS_MASK | (1n << BigIntConstructor(Signal.SIGCHLD - 1))

export interface SignalHandlerBackend {
  readonly dispatcher?: SignalDispatcher
  assertNotLanding(): void
  hasPendingLanding(): boolean
  checkActive(): void
  checkFatal(): void
  parkIfStopped?(): void
  interrupted(): number
  signal(signal: number, mode: number): number
  defaultSignal(signal: number): number
  signalMask(how: number, setPtr: number, oldPtr: number): number
  signalPending(ptr: number): number
  claimSignal(infoPtr: number): number
  sigsuspend(maskPtr: number, maskLen: number): number
  sigtimedwait(setPtr: number, signoPtr: number, infoPtr: number, timeoutPtr: number): number
  swapTemporaryMask?(tempMask: bigint): { readonly result: number; readonly previous?: bigint }
  restoreTemporaryMask?(oldMask: bigint): number
  dispatchIfDeliverable?(): void
}

/** One claimed signal's fields; each one the claim does not name is zero. */
interface RawSiginfoFields {
  readonly code?: number
  readonly pid?: number
  readonly status?: number
  readonly valLo?: number
  /** A timer's high value word or a sender's uid, which share the word at offset 16. */
  readonly valHiOrUid?: number
  readonly overrun?: number
}

/** Write the `waffle_raw_siginfo` record consumed by libc's `__waffle_signal_dispatch`. */
function writeRawSiginfo(view: DataView, fields: RawSiginfoFields = {}): void {
  dataViewSetInt32(view, RawSiginfoOffset.CODE, (fields.code ?? SiCode.SI_USER) | 0, true)
  dataViewSetInt32(view, RawSiginfoOffset.PID, (fields.pid ?? 0) | 0, true)
  dataViewSetInt32(view, RawSiginfoOffset.STATUS, (fields.status ?? 0) | 0, true)
  dataViewSetUint32(view, RawSiginfoOffset.VAL_LO, (fields.valLo ?? 0) >>> 0, true)
  dataViewSetUint32(view, RawSiginfoOffset.VAL_HI, (fields.valHiOrUid ?? 0) >>> 0, true)
  dataViewSetInt32(view, RawSiginfoOffset.OVERRUN, (fields.overrun ?? 0) | 0, true)
}

/** Validate and split `runtime_proc.signal(signal, mode)` into `(baseMode, chldFlags)`. */
function parseSignalMode(
  signal: number,
  mode: number,
): { readonly baseMode: number; readonly chldFlags: number } | undefined {
  if (!Number.isInteger(mode)) return undefined
  if (mode === RuntimeSignalMode.QUERY) {
    return { baseMode: RuntimeSignalMode.QUERY, chldFlags: 0 }
  }
  const chldFlags = mode & RuntimeSignalFlags.CHLD_MASK
  const baseMode = mode & ~RuntimeSignalFlags.CHLD_MASK
  if (baseMode < RuntimeSignalMode.DEFAULT || baseMode > RuntimeSignalMode.RAISE) {
    return undefined
  }
  if (chldFlags !== 0 && (signal !== Signal.SIGCHLD || baseMode === RuntimeSignalMode.RAISE)) {
    return undefined
  }
  if (
    (signal === Signal.SIGKILL || signal === Signal.SIGSTOP) &&
    baseMode !== RuntimeSignalMode.RAISE
  ) {
    return undefined
  }
  return { baseMode, chldFlags }
}

interface SigsuspendWaitContext {
  readonly signalView: SignalView
  readonly signalClaim: SignalClaim
  readonly waitWord: ControlCells
  readonly dispatcher?: SignalDispatcher
  readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void
  readonly checkFatal: () => void
  readonly parkIfStopped?: () => void
  readonly hasPendingLanding: () => boolean
}

/**
 * Block until a handled signal runs (or a raw no-dispatcher guest observes a pending signal).
 * Never restores the previous mask on Wasm exception (`longjmp`/`siglongjmp`) unwind.
 */
function runSigsuspendWait(ctx: SigsuspendWaitContext): void {
  for (;;) {
    const sequence = controlLoad(ctx.waitWord, 0)
    ctx.checkFatal()
    ctx.parkIfStopped?.()
    ctx.checkFatal()
    if (ctx.hasPendingLanding()) return
    if (claimedSignalPending(ctx.signalClaim, ctx.signalView.signals)) {
      if (!ctx.dispatcher) return
      if (ctx.dispatcher.isInCriticalSection) return
      const outcome = ctx.dispatcher.dispatchPendingSignals()
      if (outcome.kind !== SignalDispatchKind.dispatched || outcome.handlersRun > 0) {
        return
      }
      if (ctx.hasPendingLanding()) return
      continue
    }
    if (ctx.wait) ctx.wait(Infinity, ctx.waitWord, sequence)
    else controlWait(ctx.waitWord, 0, sequence)
  }
}

interface ClaimedStandardSignal {
  readonly signal: number
  readonly source: typeof PendingSource.STANDARD
  readonly sigchldInfoWord: bigint
}

interface ClaimedManagedQueuedSignal {
  readonly signal: number
  readonly source: typeof PendingSource.QUEUED
  readonly queued: ClaimedSignalInfo
}

type ClaimedManagedSignal = ClaimedStandardSignal | ClaimedManagedQueuedSignal

/**
 * A claimed signal's record: a queued sender's pid, uid and value, a timer's id, value and overrun,
 * or the code, pid and status of a standard delivery a secondary took.
 */
function writeQueuedSiginfo(view: DataView, queued: ClaimedSignalInfo): void {
  if (isStandardClaim(queued)) {
    const { code, pid, status } = queued
    writeRawSiginfo(view, { code, pid, status })
    return
  }
  if (queued.code !== SiCode.SI_TIMER) {
    const { code, pid, uid, value } = queued
    writeRawSiginfo(view, { code, pid, valLo: value, valHiOrUid: uid })
    return
  }
  writeRawSiginfo(view, {
    code: queued.code,
    pid: queued.timerId,
    valLo: queued.sivalLo,
    valHiOrUid: queued.sivalHi,
    overrun: queued.overrun,
  })
}

function writeClaimedSiginfo(
  host: ManagedSignalBackendOptions,
  infoPtr: number,
  claimed: ClaimedManagedSignal,
): void {
  const view = host.view(infoPtr, RAW_SIGINFO_BYTES)
  if (claimed.source === PendingSource.QUEUED) {
    writeQueuedSiginfo(view, claimed.queued)
    return
  }
  if (claimed.signal === Signal.SIGCHLD) {
    const info = unpackSigchldInfo(claimed.sigchldInfoWord)
    writeRawSiginfo(view, { code: info.code, pid: info.pid, status: info.status })
    return
  }
  writeRawSiginfo(view)
}

function parseSigtimedwaitTimeout(view: DataView): bigint | undefined {
  const sec = dataViewGetBigInt64(view, 0, true)
  const nsec = dataViewGetInt32(view, 8, true)
  if (sec < 0n || nsec < 0 || nsec >= 1_000_000_000) return undefined
  return sec * NS_PER_SEC + BigIntConstructor(nsec)
}

function waitMilliseconds(remainingNs: bigint): number {
  if (remainingNs <= 0n) return 0
  const msBig = (remainingNs + NS_PER_MS - 1n) / NS_PER_MS
  return msBig > MAX_HOST_TIMEOUT_MS_BIGINT ? MAX_HOST_TIMEOUT_MS : NumberConstructor(msBig)
}

/** How often the owner's reply to one request advances the caller's wait word (`imageRequest`). */
const OWNER_REPLY_WAKES = 1

interface SigtimedwaitContext {
  readonly host: ManagedSignalBackendOptions
  readonly waitWord: ControlCells
  /** How often a `claimMasked` that takes nothing advances `waitWord` itself. */
  readonly claimWakes: number
  readonly waitMask: bigint
  readonly signoPtr: number
  readonly infoPtr: number
  readonly zeroTimeout: boolean
  readonly deadlineNs: bigint | undefined
  readonly readNow: (clockId: SupportedClock) => bigint
  readonly claimMasked: (mask: bigint) => ClaimedManagedSignal | null
  /** The caught signals the image could take now: the cells' on the main image, the hint's on a secondary. */
  readonly deliverable: () => bigint
}

/**
 * Wait loop for POSIX `sigtimedwait`: claims any pending catchable signal in `waitMask`
 * (including blocked or default-action signals), returns `-EAGAIN` on zero timeout or deadline
 * expiry, and throws `RestartError(RestartClass.NOHAND)` when an unblocked signal interrupts it.
 *
 * It sleeps only while `waitWord` holds exactly the wakes this pass caused, counted from before
 * its first check. Any other wake since then makes the sum larger, so the pass runs again. A wake
 * of its own that lands after the sleep started ends the sleep, so counting it early loses none.
 */
function runSigtimedwaitWait(ctx: SigtimedwaitContext): number {
  for (;;) {
    const sequence = (controlLoad(ctx.waitWord, 0) + ctx.claimWakes) | 0
    ctx.host.checkFatal()
    ctx.host.parkIfStopped?.()
    ctx.host.checkFatal()
    if (ctx.host.hasPendingLanding()) return 1
    const claimed = ctx.claimMasked(ctx.waitMask)
    if (claimed) {
      dataViewSetInt32(ctx.host.view(ctx.signoPtr, SIGNO_BYTES), 0, claimed.signal | 0, true)
      if (ctx.infoPtr !== 0) writeClaimedSiginfo(ctx.host, ctx.infoPtr, claimed)
      return 0
    }
    if (ctx.zeroTimeout) return -EAGAIN
    if (processKillPending(ctx.host.signalView.signals)) {
      throw new RestartError(RestartClass.NOHAND)
    }
    const deliverable = ctx.deliverable()
    if ((deliverable & ctx.waitMask) !== 0n) continue
    if (deliverable !== 0n) {
      throw new RestartError(RestartClass.NOHAND)
    }
    if (ctx.deadlineNs === undefined) {
      if (ctx.host.wait) ctx.host.wait(Infinity, ctx.waitWord, sequence)
      else controlWait(ctx.waitWord, 0, sequence)
      continue
    }
    const remainingNs = ctx.deadlineNs - ctx.readNow(CLOCK_MONOTONIC)
    if (remainingNs <= 0n) return -EAGAIN
    const waitMs = waitMilliseconds(remainingNs)
    if (ctx.host.wait) ctx.host.wait(waitMs, ctx.waitWord, sequence)
    else controlWait(ctx.waitWord, 0, sequence, waitMs)
  }
}

export function isSignalImportName(name: string): name is SignalImportName {
  for (let i = 0; i < SIGNAL_IMPORT_NAMES.length; i++) {
    if (SIGNAL_IMPORT_NAMES[i] === name) return true
  }
  return false
}

interface ManagedSignalService {
  kill(pid: number, signal: number): void
  defaultSignal(pid: number, signal: number): void
  signalDisposition?(pid: number, signal: number, mode: number): number
  signalMask?(pid: number, how: number, set?: bigint): bigint
  claimQueuedSignal?(pid: number, signo: number, allowBlocked?: boolean): ClaimedSignalInfo | null
  /** A secondary's `signal_pending`: (its set ∪ the process's pending) ∩ its mask. */
  threadSignalPending?(): bigint
  /** A secondary's `sigtimedwait` claim: the lowest of `set` pending on it, then on the process. */
  threadSignalWait?(set: bigint): ThreadSignalWaitClaim | undefined
  /** `thread_kill` within the caller's process; returns 0 or a negated errno. */
  threadKill?(selector: number, signal: number): number
  isBooted?(): boolean
}

export interface ManagedSignalBackendOptions {
  readonly service: ManagedSignalService
  readonly pid: number
  readonly signalView: SignalView
  readonly signals: SignalTransport
  readonly dispatcher?: SignalDispatcher
  readonly park?: Int32Array
  readonly wake?: Int32Array
  readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void
  readonly nowNs?: (clockId: SupportedClock) => bigint
  /**
   * Which pending signals the image takes. A shared secondary takes those the process owner
   * holds for it: sent to it (`thread_kill`), or the process's routed to it. An own-memory member
   * takes none.
   */
  readonly signalClaim?: SignalClaim
  readonly inChildMode: () => boolean
  readonly hasPendingLanding: () => boolean
  readonly assertNotLanding: () => void
  readonly checkActive: () => void
  readonly checkFatal: () => void
  readonly parkIfStopped?: () => void
  readonly afterJobControlAction: () => void
  readonly notifyLocalWake: () => void
  readonly notifySignalPublished?: (signal: number) => void
  readonly view: (ptr: number, length: number) => DataView
  readonly runResult: (operation: () => number) => number
  readonly exitWasi: (status: number) => never
  readonly exitSignal: (signal: number) => never
}

/**
 * `signal_mask` for an own-memory member or its thread: the mask always blocks every catchable
 * signal, so blocking more changes nothing and unblocking any is `EINVAL`.
 */
function memberMask(baseHow: number, set: bigint | undefined, old?: DataView): number {
  const mask = fixedSignalMask(baseHow, set)
  if (old) dataViewSetBigUint64(old, 0, mask, true)
  return 0
}

/**
 * `signal_mask` for a shared secondary: the owner keeps the thread's own mask and delivers, in the
 * same turn, the pending thread signals the change unblocks. A default stop or termination they
 * cause is enforced here, before the caller's own dispatch. Returns the previous mask.
 */
function threadOwnMask(
  host: ManagedSignalBackendOptions,
  baseHow: number,
  set: bigint | undefined,
): bigint {
  if (!host.service.signalMask)
    throw new ProcessError(ProcessErrno.NOTSUP, "a thread's signal mask needs its process owner")
  let previous: bigint
  try {
    previous = host.service.signalMask(host.pid, baseHow, set)
  } catch (error) {
    host.checkFatal()
    throw error
  }
  if (set !== undefined) host.afterJobControlAction()
  return previous
}

function applyManagedMaskSet(
  host: ManagedSignalBackendOptions,
  baseHow: number,
  set: bigint | undefined,
  oldPtr: number,
  oldView: DataView | undefined,
  defaultSignal: (sig: number) => number,
): { readonly result: number; readonly previous: bigint } {
  const state = host.signalView.signals.signalState
  if (
    !host.inChildMode() &&
    set !== undefined &&
    host.service.signalMask &&
    (baseHow === SignalMaskHow.SETMASK ||
      baseHow === SignalMaskHow.UNBLOCK ||
      (set & OWNER_BLOCK_SIGNALS_MASK) !== 0n)
  ) {
    let previous: bigint
    try {
      previous = host.service.signalMask(host.pid, baseHow, set)
    } catch (error) {
      host.checkFatal()
      throw error
    }
    if (oldPtr !== 0) dataViewSetBigUint64(host.view(oldPtr, SIGSET_BYTES), 0, previous, true)
    host.afterJobControlAction()
    return { result: 0, previous }
  }
  const change =
    set === undefined
      ? { previous: signalMask(state), fatal: 0, stop: 0 }
      : changeSignalMask(state, baseHow, set, host.signalView.signals.interrupt)
  if (oldView) dataViewSetBigUint64(oldView, 0, change.previous, true)
  if (change.fatal) return { result: defaultSignal(change.fatal), previous: change.previous }
  if (set !== undefined) retargetNewlyBlocked(host, set & ~change.previous)
  if (change.stop && host.inChildMode())
    return { result: defaultSignal(change.stop), previous: change.previous }
  if (change.stop) {
    requestSignal(host.signalView.signals, change.stop, false)
    host.notifySignalPublished?.(change.stop)
    host.notifyLocalWake()
    host.afterJobControlAction()
  }
  return { result: 0, previous: change.previous }
}

/**
 * The main image's local `SIG_BLOCK` just blocked `blocked`. A shared signal among them that was
 * already pending may have been left for the main image alone, so an empty `SIG_BLOCK` through
 * the owner lets it route the signal to a secondary that leaves it unblocked (Linux's
 * `retarget_shared_pending`). Checking after the CAS closes the race with a publisher: one that
 * published before it is seen here, and one after it sees the signal blocked and routes it.
 */
function retargetNewlyBlocked(host: ManagedSignalBackendOptions, blocked: bigint): void {
  if (blocked === 0n || host.inChildMode() || !host.service.signalMask) return
  if ((pendingSignalBits(host.signalView.signals.signalState) & blocked) === 0n) return
  try {
    host.service.signalMask(host.pid, SignalMaskHow.BLOCK, 0n)
  } catch (error) {
    host.checkFatal()
    throw error
  }
}

/**
 * Managed `SignalHandlerBackend` used by `ProcessABI` and attached to `standalone-proc-imports.ts`
 * once `req.runtimeProcess` binds in a Worker.
 */
export function createManagedSignalBackend(
  host: ManagedSignalBackendOptions,
): SignalHandlerBackend {
  const dispatchIfDeliverable = (): void => {
    if (!host.hasPendingLanding()) host.dispatcher?.dispatchPendingSignals()
  }
  const signalClaim = host.signalClaim ?? SignalClaim.MAIN
  const member = signalClaim === SignalClaim.MEMBER
  /** A shared secondary of a process row, with its own mask and owner-held pending set. */
  const thread = signalClaim === SignalClaim.PROCESS_WIDE
  const processWide = signalClaim !== SignalClaim.MAIN

  const defaultSignal = (signal: number): number => {
    checkedSignalNumber(signal)
    if (host.signalView.onTerminalSignal !== undefined) {
      host.checkFatal()
      if (stopsByDefault(signal)) return -ProcessErrno.NOTSUP
      if (signal !== Signal.SIGKILL && !defaultSignalTerminates(signal)) return 0
      return host.signalView.onTerminalSignal(signal)
    }
    let winner = readOutcome(host.signalView.signals.outcome)
    const killed = controlLoad(host.signalView.signals.requestedSignal, 0) === Signal.SIGKILL
    if (!winner && !killed && !defaultSignalTerminates(signal)) {
      if (stopsByDefault(signal)) {
        host.service.defaultSignal(host.pid, signal)
        host.afterJobControlAction()
      }
      return 0
    }
    if (!winner || winner.kind === ProcessExitKind.SIGNALED) {
      host.service.defaultSignal(host.pid, winner?.code ?? (killed ? Signal.SIGKILL : signal))
      winner = readOutcome(host.signalView.signals.outcome)
    }
    if (!winner)
      throw new ErrorConstructor("default signal action did not publish a terminal outcome")
    if (winner.kind !== ProcessExitKind.SIGNALED) host.exitWasi(waitStatus(winner))
    host.exitSignal(winner.code)
  }

  /**
   * `raise` of a signal the main image blocks, sent through the owner as `thread_kill(1, sig)`:
   * it stays the main image's own (`SI_TKILL`), so no secondary takes it from the process. Without
   * a process owner the process has no secondary, and `-ENOSYS` sends it the local way.
   */
  const raiseBlockedOnMain = (sig: number): number => {
    if (host.inChildMode() || !host.service.threadKill) return -ENOSYS
    if ((controlLoad(host.signalView.signals.signalState, sig) & SIGNAL_BLOCKED) === 0)
      return -ENOSYS
    const result = host.service.threadKill(MAIN_THREAD_ID, sig)
    host.checkFatal()
    return result
  }

  const jobControlSignal = (signal: number, baseMode: number): number => {
    if (baseMode === RuntimeSignalMode.RAISE) {
      const directed = raiseBlockedOnMain(signal)
      if (directed !== -ENOSYS) {
        host.afterJobControlAction()
        return directed
      }
      if (host.service.signalDisposition) {
        host.service.kill(host.pid, signal)
      } else {
        requestSignal(host.signals, signal, isLocalSignalScopeFor(host.service, host.pid))
        host.notifySignalPublished?.(signal)
        host.notifyLocalWake()
      }
      host.afterJobControlAction()
      dispatchIfDeliverable()
      return 0
    }
    if (host.service.signalDisposition) {
      try {
        host.service.signalDisposition(host.pid, signal, baseMode)
      } catch (error) {
        host.checkFatal()
        throw error
      }
      host.afterJobControlAction()
      return 0
    }
    const outcome = applySignalDisposition(
      host.signals.signalState,
      signal,
      baseMode,
      host.signals.interrupt,
    )
    if (outcome === SignalDispositionOutcome.FATAL) return defaultSignal(signal)
    if (outcome === SignalDispositionOutcome.STOP) {
      requestSignal(host.signals, signal, false)
      host.notifySignalPublished?.(signal)
      host.notifyLocalWake()
      host.afterJobControlAction()
    }
    return 0
  }

  const claimNextSignal = (waitMask?: bigint): ClaimedManagedSignal | null => {
    const resolveOnOwner = host.service.claimQueuedSignal !== undefined && !host.inChildMode()
    for (let attempts = 0; attempts < 64; attempts++) {
      const claimed =
        waitMask === undefined
          ? takeSignalWithInfo(
              host.signalView.signals.signalState,
              host.signalView.signals.interrupt,
              host.signalView.signals.sigchldInfo,
              resolveOnOwner,
            )
          : takeMaskedPendingSignalWithInfo(
              host.signalView.signals.signalState,
              waitMask,
              host.signalView.signals.interrupt,
              host.signalView.signals.sigchldInfo,
              resolveOnOwner,
            )
      host.checkFatal()
      if (claimed.signal === 0) return null
      if (claimed.source === PendingSource.STANDARD) {
        return {
          signal: claimed.signal,
          source: PendingSource.STANDARD,
          sigchldInfoWord: claimed.sigchldInfoWord,
        }
      }
      const allowBlocked = waitMask !== undefined
      const queued = host.inChildMode()
        ? null
        : (host.service.claimQueuedSignal?.(host.pid, claimed.signal, allowBlocked) ?? null)
      host.checkFatal()
      if (queued) return { signal: claimed.signal, source: PendingSource.QUEUED, queued }
      if (!host.service.claimQueuedSignal || host.inChildMode()) {
        clearQueuedPendingBit(
          host.signalView.signals.signalState,
          claimed.signal,
          host.signalView.signals.interrupt,
        )
      }
    }
    return null
  }

  /**
   * A secondary takes the signal its hint names from its own set on the owner, with the siginfo it
   * was sent with. The owner rechecks it, so a stale hint takes nothing.
   */
  const takeThreadSignal = () => {
    const signal = threadSignalHint(host.signalView.signals)
    if (signal === NO_THREAD_SIGNAL) return undefined
    const queued = host.service.claimQueuedSignal?.(host.pid, signal, false)
    host.checkFatal()
    return queued ? { signal, queued } : undefined
  }

  const interrupted = (): number => {
    host.parkIfStopped?.()
    host.checkFatal()
    if (member) return 0
    if (thread) return takeThreadSignal()?.signal ?? 0
    const claimed = claimNextSignal()
    host.checkFatal()
    return claimed ? claimed.signal : 0
  }

  /**
   * Only a shared-memory thread forwards raised job-control signals to its process.
   * An own-memory member discards every directed catchable signal.
   */
  const raiseProcessWide = (sig: number): number => {
    if (member || !isJobControlSignal(sig)) return 0
    host.service.kill(host.pid, sig)
    host.afterJobControlAction()
    return 0
  }

  const raiseStandardSignal = (sig: number): number => {
    const directed = raiseBlockedOnMain(sig)
    if (directed !== -ENOSYS) return directed
    if (
      !host.inChildMode() &&
      host.service.signalDisposition &&
      (sig === Signal.SIGCHLD || host.service.isBooted?.())
    ) {
      host.service.kill(host.pid, sig)
      host.afterJobControlAction()
      dispatchIfDeliverable()
      return 0
    }
    const localScope =
      host.signalView.onTerminalSignal === undefined &&
      isLocalSignalScopeFor(host.service, host.pid)
    const result = requestSelfSignal(host.signalView.signals, sig, localScope)
    // An exec is sealed: refused, as the owner refuses every request of this image now.
    if (result.action === SignalAction.FENCED) return -ProcessErrno.SRCH
    if (
      result.action === SignalAction.DEFAULT &&
      result.outcome?.kind === ProcessExitKind.SIGNALED
    ) {
      return defaultSignal(result.outcome.code)
    }
    if (
      result.action === SignalAction.HANDLED ||
      result.action === SignalAction.BLOCKED ||
      result.action === SignalAction.DEFAULT
    ) {
      host.notifySignalPublished?.(sig)
    }
    dispatchIfDeliverable()
    return 0
  }

  const signal = (sig: number, mode: number): number =>
    host.runResult(() => {
      checkedSignalNumber(sig)
      const parsed = parseSignalMode(sig, mode)
      if (!parsed) return -ProcessErrno.INVAL
      if (member && parsed.baseMode !== RuntimeSignalMode.RAISE) {
        if (parsed.baseMode !== RuntimeSignalMode.QUERY) return -ProcessErrno.INVAL
        return host.service.signalDisposition?.(host.pid, sig, parsed.baseMode) ?? -ENOSYS
      }
      if (parsed.baseMode === RuntimeSignalMode.QUERY) {
        return signalDisposition(host.signalView.signals.signalState, sig)
      }
      if (processWide && parsed.baseMode === RuntimeSignalMode.RAISE && isCatchableSignal(sig))
        return raiseProcessWide(sig)
      if (!host.inChildMode() && isJobControlSignal(sig)) {
        return jobControlSignal(sig, parsed.baseMode)
      }
      if (
        host.inChildMode() &&
        parsed.baseMode === RuntimeSignalMode.RAISE &&
        sig === Signal.SIGSTOP
      ) {
        return -ProcessErrno.NOTSUP
      }
      if (parsed.baseMode === RuntimeSignalMode.RAISE) return raiseStandardSignal(sig)
      if (!host.inChildMode() && host.service.signalDisposition) {
        try {
          host.service.signalDisposition(host.pid, sig, parsed.baseMode | parsed.chldFlags)
        } catch (error) {
          host.checkFatal()
          throw error
        }
        host.afterJobControlAction()
        return 0
      }
      const outcome = applySignalDisposition(
        host.signalView.signals.signalState,
        sig,
        parsed.baseMode,
        host.signalView.signals.interrupt,
      )
      return outcome === SignalDispositionOutcome.NONE ? 0 : defaultSignal(sig)
    })

  const changeMask = (how: number, setPtr: number, oldPtr: number): number => {
    host.checkFatal()
    const baseHow = how & ~RuntimeSigmaskFlags.NO_DISPATCH
    if (
      setPtr !== 0 &&
      (!Number.isInteger(how) ||
        (baseHow !== SignalMaskHow.BLOCK &&
          baseHow !== SignalMaskHow.UNBLOCK &&
          baseHow !== SignalMaskHow.SETMASK))
    ) {
      return -ProcessErrno.INVAL
    }
    // Validate both guest spans before mutating the signal mask.
    const old = oldPtr === 0 ? undefined : host.view(oldPtr, SIGSET_BYTES)
    const set =
      setPtr === 0 ? undefined : dataViewGetBigUint64(host.view(setPtr, SIGSET_BYTES), 0, true)
    if (member) return memberMask(baseHow, set, old)
    if (thread) {
      const previous = threadOwnMask(host, baseHow, set)
      if (old) dataViewSetBigUint64(old, 0, previous, true)
      return 0
    }
    return applyManagedMaskSet(host, baseHow, set, oldPtr, old, defaultSignal).result
  }

  /** A due handler runs before any return without `NO_DISPATCH`, also when the call only reads the
   * mask or is refused. A call that sends a mask looks at the cells, the others at the hint. */
  const signalMaskImport = (how: number, setPtr: number, oldPtr: number): number => {
    const result = host.runResult(() => changeMask(how, setPtr, oldPtr))
    if ((how & RuntimeSigmaskFlags.NO_DISPATCH) !== 0) return result
    if (setPtr !== 0 || host.dispatcher?.deliveryHinted) dispatchIfDeliverable()
    return result
  }

  const claimThreadSignal = (infoPtr: number): number => {
    if (!host.service.claimQueuedSignal) return -ENOSYS
    host.view(infoPtr, RAW_SIGINFO_BYTES)
    host.parkIfStopped?.()
    host.checkFatal()
    if (host.hasPendingLanding()) return 0
    const taken = takeThreadSignal()
    if (!taken) return 0
    writeQueuedSiginfo(host.view(infoPtr, RAW_SIGINFO_BYTES), taken.queued)
    host.dispatcher?.noteClaimed(taken.signal)
    return taken.signal
  }

  const claimSignal = (infoPtr: number): number =>
    host.runResult(() => {
      if (member) return -ProcessErrno.INVAL
      if (thread) return claimThreadSignal(infoPtr)
      // Validate output span before consuming any signal.
      host.view(infoPtr, RAW_SIGINFO_BYTES)
      host.parkIfStopped?.()
      host.checkFatal()
      if (host.hasPendingLanding()) return 0
      const claimed = claimNextSignal()
      if (!claimed) return 0
      writeClaimedSiginfo(host, infoPtr, claimed)
      host.dispatcher?.noteClaimed(claimed.signal)
      return claimed.signal
    })

  const sigsuspend = (maskPtr: number, maskLen: number): number =>
    host.runResult(() => {
      if (member) return -ProcessErrno.INVAL
      const len = maskLen >>> 0
      if (len !== 0 && len !== SIGSET_BYTES) return -ProcessErrno.INVAL
      host.checkFatal()
      const tempMask =
        len === SIGSET_BYTES
          ? dataViewGetBigUint64(host.view(maskPtr, SIGSET_BYTES), 0, true)
          : undefined
      let oldMask: bigint | undefined
      if (tempMask !== undefined) {
        const swap = swapTemporaryMask(tempMask)
        if (swap.result !== 0) return swap.result
        oldMask = swap.previous
      }
      const waitWord = host.park ?? host.wake ?? host.signalView.physicalInterrupt
      runSigsuspendWait({
        signalView: host.signalView,
        signalClaim,
        waitWord,
        dispatcher: host.dispatcher,
        wait: host.wait,
        checkFatal: host.checkFatal,
        parkIfStopped: host.parkIfStopped,
        hasPendingLanding: host.hasPendingLanding,
      })
      if (host.hasPendingLanding()) return 1
      // Normal return only: Wasm exception unwind (longjmp/siglongjmp) skips mask restoration.
      if (oldMask !== undefined) {
        const restored = restoreTemporaryMask(oldMask)
        if (restored !== 0) return restored
        dispatchIfDeliverable()
        if (host.hasPendingLanding()) return 1
      }
      return -EINTR
    })

  /**
   * A secondary's `sigtimedwait` claim: the owner takes the lowest signal of `waitMask` from the
   * thread's own set, then from the process's shared set.
   */
  const claimThreadWaited = (waitMask: bigint): ClaimedManagedSignal | null => {
    if (!host.service.threadSignalWait)
      throw new ProcessError(ProcessErrno.NOTSUP, "a thread's sigtimedwait needs its process owner")
    const claim = host.service.threadSignalWait(waitMask)
    host.checkFatal()
    return claim ? { signal: claim.signal, source: PendingSource.QUEUED, queued: claim.info } : null
  }

  const deliverableNow = (): bigint =>
    thread
      ? threadSignalSet(host.signalView.signals)
      : deliverableSignalSet(host.signalView.signals.signalState)

  const sigtimedwait = (
    setPtr: number,
    signoPtr: number,
    infoPtr: number,
    timeoutPtr: number,
  ): number =>
    host.runResult(() => {
      if (member) return -ProcessErrno.INVAL
      if (setPtr === 0 || signoPtr === 0) return -EFAULT
      // Validate all guest pointers and timeout fields before consuming any signal or waiting.
      const setView = host.view(setPtr, SIGSET_BYTES)
      host.view(signoPtr, SIGNO_BYTES)
      if (infoPtr !== 0) host.view(infoPtr, RAW_SIGINFO_BYTES)
      let requestedNs: bigint | undefined
      if (timeoutPtr !== 0) {
        requestedNs = parseSigtimedwaitTimeout(host.view(timeoutPtr, RAW_TIMESPEC_BYTES))
        if (requestedNs === undefined) return -ProcessErrno.INVAL
      }
      const waitMask = dataViewGetBigUint64(setView, 0, true) & CATCHABLE_SIGNALS_MASK
      const readNow = host.nowNs ?? nowNs
      const deadlineNs =
        requestedNs !== undefined && requestedNs > 0n
          ? readNow(CLOCK_MONOTONIC) + requestedNs
          : undefined
      const waitWord = host.park ?? host.wake ?? host.signalView.physicalInterrupt
      const rc = runInterruptibleImport(
        host.dispatcher,
        () =>
          runSigtimedwaitWait({
            host,
            waitWord,
            waitMask,
            signoPtr,
            infoPtr,
            zeroTimeout: requestedNs === 0n,
            deadlineNs,
            readNow,
            claimMasked: thread ? claimThreadWaited : claimNextSignal,
            claimWakes: thread && (host.park || host.wake) ? OWNER_REPLY_WAKES : 0,
            deliverable: deliverableNow,
          }),
        () => {
          host.checkFatal()
          return host.hasPendingLanding() ? 1 : -EINTR
        },
      )
      return host.hasPendingLanding() ? 1 : rc
    })

  const swapTemporaryMask = (
    tempMask: bigint,
  ): { readonly result: number; readonly previous?: bigint } => {
    host.checkFatal()
    if (member) {
      const previous = fixedSignalMask(SignalMaskHow.SETMASK, tempMask)
      return { result: 0, previous }
    }
    if (thread) return { result: 0, previous: threadOwnMask(host, SignalMaskHow.SETMASK, tempMask) }
    return applyManagedMaskSet(host, SignalMaskHow.SETMASK, tempMask, 0, undefined, defaultSignal)
  }

  const restoreTemporaryMask = (oldMask: bigint): number => {
    if (member) {
      fixedSignalMask(SignalMaskHow.SETMASK, oldMask)
      return 0
    }
    if (thread) {
      threadOwnMask(host, SignalMaskHow.SETMASK, oldMask)
      return 0
    }
    return applyManagedMaskSet(host, SignalMaskHow.SETMASK, oldMask, 0, undefined, defaultSignal)
      .result
  }

  /** `sigpending`: a secondary asks the owner, which holds its set. */
  const pendingSet = (): bigint => {
    if (member) return 0n
    if (!thread) return blockedPendingSignals(host.signalView.signals.signalState)
    if (!host.service.threadSignalPending)
      throw new ProcessError(ProcessErrno.NOTSUP, "a thread's pending signals need its owner")
    return host.service.threadSignalPending()
  }

  return {
    dispatcher: host.dispatcher,
    assertNotLanding: host.assertNotLanding,
    hasPendingLanding: host.hasPendingLanding,
    checkActive: host.checkActive,
    checkFatal: host.checkFatal,
    parkIfStopped: host.parkIfStopped,
    interrupted,
    signal,
    defaultSignal: (sig) => host.runResult(() => defaultSignal(sig)),
    signalMask: signalMaskImport,
    signalPending: (ptr) =>
      host.runResult(() => {
        const view = host.view(ptr, SIGSET_BYTES)
        dataViewSetBigUint64(view, 0, pendingSet(), true)
        return 0
      }),
    claimSignal,
    sigsuspend,
    sigtimedwait,
    swapTemporaryMask,
    restoreTemporaryMask,
    dispatchIfDeliverable,
  }
}

/**
 * `runtime_proc.signal(SIGABRT, ABORT)`: the process ends by `SIGABRT` through its arbiter, as
 * `abort()` must, whatever handler, mask or disposition is installed. Returns only on refusal.
 */
function abortProcess(backend: SignalHandlerBackend, signal: number): number {
  if (signal !== Signal.SIGABRT) return -ProcessErrno.INVAL
  let result: number
  try {
    result = backend.defaultSignal(Signal.SIGABRT)
  } catch (error) {
    if (isInstance(error, ProcessError)) return -error.errno
    throw error
  }
  // The published outcome unwinds the guest here; it never resumes after `abort()`.
  backend.checkActive()
  return result
}

/**
 * Canonical `runtime_proc` signal import factory shared by standalone Workers (`standalone-proc-imports.ts`)
 * and `ProcessABI` (`proc/abi.ts`).
 */
export function createSignalHandlers(
  getBackend: () => SignalHandlerBackend,
): Readonly<Record<SignalImportName, (...args: number[]) => number>> {
  const handleSignalZero = (backend: SignalHandlerBackend, mode: number): number => {
    if (mode === RuntimeSignalMode.CRITICAL_ENTER) {
      backend.assertNotLanding()
      backend.checkActive()
      backend.dispatcher?.enterCritical()
      return 0
    }
    if (mode === RuntimeSignalMode.CRITICAL_EXIT) {
      backend.assertNotLanding()
      backend.checkActive()
      backend.dispatcher?.exitCritical()
      return 0
    }
    if (mode === RuntimeSignalMode.CRITICAL_EXIT_DISPATCH) {
      backend.assertNotLanding()
      backend.checkActive()
      const restart = backend.dispatcher?.exitCriticalAndDispatch() ?? 0
      backend.checkActive()
      return restart
    }
    if (mode === RuntimeSignalMode.CHECK_FATAL) {
      if (backend.hasPendingLanding()) {
        backend.checkFatal()
        return 1
      }
      backend.parkIfStopped?.()
      backend.checkFatal()
      return 0
    }
    if (mode === RuntimeSignalMode.DEFAULT) {
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.interrupted()
      backend.checkActive()
      return result
    }
    backend.assertNotLanding()
    backend.checkActive()
    return -ProcessErrno.INVAL
  }

  return objectFreeze({
    interrupted: () => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.interrupted()
      backend.checkActive()
      return result
    },
    signal: (signal?: number, mode?: number) => {
      const backend = getBackend()
      const sig = signal!
      const rawMode = mode!
      if (sig === 0) return handleSignalZero(backend, rawMode)
      backend.assertNotLanding()
      backend.checkActive()
      if (rawMode === RuntimeSignalMode.ABORT) return abortProcess(backend, sig)
      const result = backend.signal(sig, rawMode)
      backend.checkActive()
      return result
    },
    default_signal: (signal?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      try {
        const result = backend.defaultSignal(signal!)
        backend.checkActive()
        return result
      } catch (error) {
        if (isInstance(error, ProcessError)) return -error.errno
        throw error
      }
    },
    signal_mask: (how?: number, setPtr?: number, oldPtr?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.signalMask(how!, setPtr!, oldPtr!)
      backend.checkActive()
      return result
    },
    signal_pending: (ptr?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.signalPending(ptr!)
      backend.checkActive()
      return result
    },
    claim_signal: (infoPtr?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.claimSignal(infoPtr!)
      backend.checkActive()
      return result
    },
    sigsuspend: (maskPtr?: number, maskLen?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.sigsuspend(maskPtr!, maskLen!)
      backend.checkActive()
      return result
    },
    sigtimedwait: (setPtr?: number, signoPtr?: number, infoPtr?: number, timeoutPtr?: number) => {
      const backend = getBackend()
      backend.assertNotLanding()
      backend.checkActive()
      const result = backend.sigtimedwait(setPtr!, signoPtr!, infoPtr!, timeoutPtr!)
      backend.checkActive()
      return result
    },
  })
}
