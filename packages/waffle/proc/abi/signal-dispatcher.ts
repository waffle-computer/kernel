import {
  DispatchFlags,
  MAX_SIGNAL_NESTING,
  shouldRestartInterrupt,
  SignalDispatchKind,
  type RestartClassValue,
  type SignalDispatcherHandle,
  type SignalDispatchResult,
} from "../../core/control/signal-restart.js"
import { exitReason } from "../../core/control/guest-exit.js"
import { forgetHandlerError, recordHandlerError } from "../../core/control/handler-error.js"
import { atomicsLoad, Int32ArrayConstructor, workerWrites } from "../intrinsics/core.js"
import { controlLoad, controlValueWord } from "../control.js"
import {
  asksToEnd,
  claimedSignalPending,
  claimedSignalSet,
  endRequestPending,
  mayHoldPendingSignal,
  SignalClaim,
  retireSignalHint,
  threadSignalPending,
  type SignalTransport,
  type SignalView,
} from "../signals.js"

const MAX_EMPTY_DISPATCH_ITERATIONS = 64
const NO_SIGNAL = 0
/** The value of a hint word that names no signal. */
const NOT_HINTED = 0
/** The hint of an image that has no signals to take. */
const NEVER_HINTED = new Int32ArrayConstructor(1)

interface WaitAttempt {
  readonly sequence: number
  readonly pending: bigint
}

export interface SignalDispatcherOptions {
  readonly signalView: () => SignalView | undefined
  readonly hasPendingLanding?: () => boolean
  readonly checkFatal: () => void
  readonly parkIfJobStopped?: () => void
  /**
   * Which signals the image's handlers take. The main image takes the process's; a shared
   * secondary takes those the process owner holds for it, announced by its hint; an own-memory
   * member binds no guest dispatcher and runs no handler.
   */
  readonly signalClaim?: SignalClaim
}

/**
 * Per-image signal handler dispatcher bridging the host kernel's signal cells with the guest's
 * exported `__waffle_signal_dispatch() -> i32` thunk. Owns `criticalDepth` deferral,
 * `MAX_SIGNAL_NESTING`, and Wasm exception (`longjmp`/`siglongjmp`) unwind hygiene.
 */
export class SignalDispatcher implements SignalDispatcherHandle {
  private guestDispatch: (() => number) | undefined
  private emptyWait: WaitAttempt | undefined
  private criticalDepth = 0
  private hostDispatchDepth = 0
  /** The signal the running dispatch claimed for its handler. A nested dispatch has its own. */
  private claimedSignal = NO_SIGNAL
  private deferredRestartClass: RestartClassValue | undefined
  private readonly claim: SignalClaim
  /** The view whose hint imports ask, from the first one on, and the word of its signals. */
  private hintView: SignalView | undefined
  private hintedSignals: SignalTransport | undefined
  private hint: Int32Array = NEVER_HINTED

  constructor(private readonly options: SignalDispatcherOptions) {
    this.claim = options.signalClaim ?? SignalClaim.MAIN
  }

  /** Bind the guest's exported `__waffle_signal_dispatch` function right after instantiation. */
  bind(exportFn: unknown): void {
    const takesSignals = this.claim !== SignalClaim.MEMBER
    this.guestDispatch =
      takesSignals && typeof exportFn === "function" ? (exportFn as () => number) : undefined
    this.hintView = undefined
  }

  /** Nonconsuming readiness of the signals this image's handlers take. */
  private pending(view: SignalView): boolean {
    return claimedSignalPending(this.claim, view.signals)
  }

  /** The cheap pre-check: a handled signal may be deliverable to this image. */
  private mayHold(view: SignalView): boolean {
    if (this.claim === SignalClaim.MAIN) return mayHoldPendingSignal(view.signals.signalState)
    return threadSignalPending(view.signals)
  }

  /** The exact deliverable set two wait attempts compare. */
  private deliverable(view: SignalView): bigint {
    return claimedSignalSet(this.claim, view.signals)
  }

  get hasDispatcher(): boolean {
    return this.guestDispatch !== undefined && this.options.signalView() !== undefined
  }

  get endRequestPending(): boolean {
    const view = this.options.signalView()
    return view !== undefined && endRequestPending(this.claim, view.signals)
  }

  get deliveryHinted(): boolean {
    if (this.guestDispatch === undefined) return false
    const view = (this.hintView ??= this.options.signalView())
    if (view === undefined) return false
    // A fork child's mode puts its own signals in the view, and the parent's back.
    if (view.signals !== this.hintedSignals) this.bindHint(view.signals)
    return atomicsLoad(this.hint, 0) !== NOT_HINTED
  }

  private bindHint(signals: SignalTransport): void {
    const word = this.claim === SignalClaim.MAIN ? signals.interrupt : signals.threadSignal
    this.hint = word ? controlValueWord(word) : NEVER_HINTED
    this.hintedSignals = signals
  }

  get dispatching(): boolean {
    return this.hostDispatchDepth !== 0
  }

  get forkDeferred(): boolean {
    return this.criticalDepth === 1
  }

  get isInCriticalSection(): boolean {
    return this.criticalDepth > 0
  }

  enterCritical(): void {
    if (this.criticalDepth === 0) this.deferredRestartClass = undefined
    this.criticalDepth++
  }

  exitCritical(): void {
    if (this.criticalDepth > 0) this.criticalDepth--
    if (this.criticalDepth === 0) this.deferredRestartClass = undefined
  }

  /** The guest's dispatch claims one signal, then runs its handler. */
  noteClaimed(signal: number): void {
    if (this.dispatching && this.claimedSignal === NO_SIGNAL) this.claimedSignal = signal
  }

  recordDeferredRestartClass(cls: RestartClassValue): void {
    if (this.criticalDepth > 0) this.deferredRestartClass = cls
  }

  /**
   * Leave a libc buffer-cleanup critical section, dispatch any deferred signals, and return `1`
   * iff an interruption deferred inside this critical section qualifies for restart under the
   * canonical host restart matrix (`shouldRestartInterrupt`).
   */
  exitCriticalAndDispatch(): number {
    const deferredClass = this.criticalDepth === 1 ? this.deferredRestartClass : undefined
    if (this.criticalDepth > 0) this.criticalDepth--
    if (this.criticalDepth > 0) return 0
    this.deferredRestartClass = undefined
    this.options.checkFatal()
    if (this.options.hasPendingLanding?.()) return 0
    const outcome = this.dispatchPendingSignals()
    if (deferredClass === undefined) return 0
    return shouldRestartInterrupt(deferredClass, outcome) ? 1 : 0
  }

  /** Reset guest critical-section depth when restoring a parent image after Phase 1 fork landing. */
  resetCritical(): void {
    this.criticalDepth = 0
    this.deferredRestartClass = undefined
  }

  /**
   * O(1) hot-path gate for `__waffle_fatal` rewriter checkpoints: returns true only when a guest
   * dispatcher is bound, no critical section or pending fork landing is active, and the advisory
   * interrupt hint indicates a signal may be deliverable.
   */
  canDispatchAtCheckpoint(): boolean {
    // Checkpoint delivery is the main image's only: a secondary takes its signals at waits.
    if (this.claim !== SignalClaim.MAIN) return false
    const view = this.checkpointView()
    if (!view) return false
    return controlLoad(view.signals.interrupt, 0) !== 0 && this.pending(view)
  }

  private checkpointView(): SignalView | undefined {
    if (!this.guestDispatch || this.criticalDepth > 0) return
    if (this.hostDispatchDepth >= MAX_SIGNAL_NESTING || this.options.hasPendingLanding?.()) return
    return this.options.signalView()
  }

  /** A wake hint may already have been cleared. Only the cells can justify skipping sleep. */
  shouldInterruptWait(park: Int32Array): boolean {
    const previous = this.emptyWait
    this.emptyWait = undefined
    const view = this.checkpointView()
    if (!view) return false
    if (!previous) return this.mayHold(view)
    const pending = this.deliverable(view)
    return (
      pending !== 0n && (pending !== previous.pending || controlLoad(park, 0) !== previous.sequence)
    )
  }

  /** Sample before invoking the thunk. Even the same pending bit may be a fresh delivery. */
  dispatchAfterWait(park: Int32Array): void {
    const view = this.checkpointView()
    if (!view || !this.mayHold(view)) return
    const sequence = controlLoad(park, 0)
    const pending = this.deliverable(view)
    if (pending !== 0n) this.drain({ sequence, pending })
  }

  /**
   * Post-effect delivery epilogue for committed blocking imports: always enforces physical kills
   * (`checkFatal`), explicitly bypasses dispatch during pending Phase 1 fork landings so `EPIPE`
   * reaches libc's landing hook, and otherwise drains pending handled signals before returning.
   */
  dispatchAfterEffect(): void {
    this.options.checkFatal()
    if (this.options.hasPendingLanding?.()) return
    if (!this.guestDispatch || this.criticalDepth > 0) return
    const view = this.options.signalView()
    if (!view) return
    if (!this.pending(view)) {
      this.retireHint(view.signals)
      // One may have come since the first look, and the caller asks only once.
      if (!this.pending(view)) return
    }
    this.dispatchPendingSignals()
  }

  /** The process owner keeps a secondary's hint exact, so only the process's can be stale. */
  private retireHint(signals: SignalTransport): void {
    if (this.claim !== SignalClaim.MAIN) return
    retireSignalHint(signals.signalState, signals.interrupt)
    this.options.checkFatal()
  }

  /**
   * Iteratively invoke `__waffle_signal_dispatch()` while deliverable handled signals remain.
   * Distinguishes `{ kind: SignalDispatchKind.noDispatcher }` (raw Wasm guests or no bound `SignalView`),
   * `{ kind: SignalDispatchKind.deferred }` (libc critical section active), `{ kind: SignalDispatchKind.capped }` (nesting cap,
   * pending fork landing, or unclaimable pending signal), and `{ kind: "dispatched", ... }`.
   */
  dispatchPendingSignals(): SignalDispatchResult {
    return this.drain()
  }

  private drain(attempt?: WaitAttempt): SignalDispatchResult {
    this.options.checkFatal()
    if (this.options.hasPendingLanding?.()) return { kind: SignalDispatchKind.capped }
    const dispatch = this.guestDispatch
    if (!dispatch || !this.options.signalView()) return { kind: SignalDispatchKind.noDispatcher }
    if (this.criticalDepth > 0) return { kind: SignalDispatchKind.deferred }
    if (this.hostDispatchDepth >= MAX_SIGNAL_NESTING) return { kind: SignalDispatchKind.capped }
    let handlersRun = 0
    let restart = false
    let endsDownload = false
    let emptyIterations = 0
    for (;;) {
      this.options.checkFatal()
      this.options.parkIfJobStopped?.()
      this.options.checkFatal()
      if (this.options.hasPendingLanding?.()) {
        return handlersRun > 0
          ? { kind: SignalDispatchKind.dispatched, handlersRun, restart, endsDownload }
          : { kind: SignalDispatchKind.capped }
      }
      if (this.criticalDepth > 0) {
        return handlersRun > 0
          ? { kind: SignalDispatchKind.dispatched, handlersRun, restart, endsDownload }
          : { kind: SignalDispatchKind.deferred }
      }
      if (this.hostDispatchDepth >= MAX_SIGNAL_NESTING) {
        return handlersRun > 0
          ? { kind: SignalDispatchKind.dispatched, handlersRun, restart, endsDownload }
          : { kind: SignalDispatchKind.capped }
      }
      const view = this.options.signalView()
      if (!view || !this.pending(view)) break
      const { flags, signal } = this.invokeOnce(dispatch, view)
      if ((flags & DispatchFlags.RAN) !== 0) {
        this.emptyWait = undefined
        if (handlersRun === 0) restart = (flags & DispatchFlags.SA_RESTART) !== 0
        // A cancel can come during any handler of the delivery, after the first chose to restart.
        const cancels = (flags & DispatchFlags.NO_RESTART) !== 0
        if (cancels) restart = false
        if (cancels || ((flags & DispatchFlags.SA_RESTART) === 0 && asksToEnd(signal)))
          endsDownload = true
        handlersRun++
        emptyIterations = 0
        continue
      }
      emptyIterations++
      if (emptyIterations >= MAX_EMPTY_DISPATCH_ITERATIONS) {
        if (attempt && handlersRun === 0) this.emptyWait = attempt
        return handlersRun > 0
          ? { kind: SignalDispatchKind.dispatched, handlersRun, restart, endsDownload }
          : { kind: SignalDispatchKind.capped }
      }
    }
    return { kind: SignalDispatchKind.dispatched, handlersRun, restart, endsDownload }
  }

  private invokeOnce(
    dispatch: () => number,
    view: SignalView,
  ): { flags: number; signal: number } {
    // The interrupted code may not have read it yet, and the handler can spawn a program itself.
    const { spawnDiagnostic } = view
    const savedCritical = this.criticalDepth
    const savedSignal = this.claimedSignal
    // Libc's __waffle_signal_dispatch calls CRITICAL_EXIT right before invoking the user handler,
    // so the prelude (claim_signal, SA_RESETHAND, sa_mask block) stays non-reentrant while user
    // handlers still allow nested signals up to MAX_SIGNAL_NESTING.
    this.criticalDepth = savedCritical + 1
    this.hostDispatchDepth++
    this.claimedSignal = NO_SIGNAL
    try {
      workerWrites?.checkpoint()
      const flags = dispatch() | 0
      forgetHandlerError()
      view.spawnDiagnostic = spawnDiagnostic
      return { flags, signal: this.claimedSignal }
    } catch (error) {
      const reason = exitReason(error)
      recordHandlerError(reason)
      throw reason
    } finally {
      this.hostDispatchDepth--
      this.criticalDepth = savedCritical
      this.claimedSignal = savedSignal
    }
  }
}
