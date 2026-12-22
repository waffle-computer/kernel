import { type ControlCells, controlLoad, controlWait } from "../control/cells.js"
import { rethrowStackExhaustion } from "../../proc/intrinsics/core.js"
import { NodeKinds } from "../node-kinds.js"
import { CLOCK_MONOTONIC, nowNs } from "./constants.js"
import type { SleepDeadline } from "./sleep-deadline.js"
import { nextChunkDelayMs } from "./timer-math.js"

const Int32ArrayConstructor = Int32Array
const MapConstructor = Map
const SetConstructor = Set
const objectFreeze = Object.freeze
const reflectApply = Reflect.apply
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor
const mapHasMethod = Map.prototype.has
const mapSetMethod = Map.prototype.set
const mapDeleteMethod = Map.prototype.delete
const setAddMethod = Set.prototype.add
const setHasMethod = Set.prototype.has
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object
const typedArrayBufferGetter = getOwnPropertyDescriptor(typedArrayProto, "buffer")!.get!
const typedArrayByteOffsetGetter = getOwnPropertyDescriptor(typedArrayProto, "byteOffset")!.get!
const typedArrayLengthGetter = getOwnPropertyDescriptor(typedArrayProto, "length")!.get!
const arrayBufferByteLengthGetter = getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  "byteLength",
)!.get!

function mapHas<K, V>(map: Map<K, V>, key: K): boolean {
  return reflectApply(mapHasMethod, map, [key]) as boolean
}

function mapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  reflectApply(mapSetMethod, map, [key, value])
}

function mapDelete<K, V>(map: Map<K, V>, key: K): boolean {
  return reflectApply(mapDeleteMethod, map, [key]) as boolean
}

function setAdd<T>(set: Set<T>, value: T): void {
  reflectApply(setAddMethod, set, [value])
}

function setHas<T>(set: Set<T>, value: T): boolean {
  return reflectApply(setHasMethod, set, [value]) as boolean
}

function typedArrayBuffer(view: ArrayBufferView): ArrayBufferLike {
  return reflectApply(typedArrayBufferGetter, view, []) as ArrayBufferLike
}

function typedArrayByteOffset(view: ArrayBufferView): number {
  return reflectApply(typedArrayByteOffsetGetter, view, []) as number
}

function typedArrayLength(view: ArrayBufferView): number {
  return reflectApply(typedArrayLengthGetter, view, []) as number
}

/** Recheck interval (ms) used ONLY when a wait set includes an unregistered/legacy adapter. */
const UNREGISTERED_ADAPTER_RECHECK_MS = 10

function isSharedBackingBuffer(buffer: ArrayBufferLike): boolean {
  try {
    reflectApply(arrayBufferByteLengthGetter, buffer, [])
    return false
  } catch (error) {
    rethrowStackExhaustion(error)
    return true
  }
}

/** True iff `word` is a single-element `Int32Array` backed by a `SharedArrayBuffer`. */
export function isSharedSingleInt32(word?: ControlCells): word is Int32Array {
  return (
    word !== undefined &&
    word instanceof Int32ArrayConstructor &&
    typedArrayLength(word) === 1 &&
    isSharedBackingBuffer(typedArrayBuffer(word))
  )
}

/** True iff `first` and `second` point to the exact same single shared `Int32Array` word. */
export function sameSharedWord(first: ControlCells | undefined, second: Int32Array): boolean {
  return (
    isSharedSingleInt32(first) &&
    typedArrayBuffer(first) === typedArrayBuffer(second) &&
    typedArrayByteOffset(first) === typedArrayByteOffset(second)
  )
}

export const WaitWordKind = objectFreeze({
  DIRECTORY: "directory",
  PARK: "park",
  LEGACY: "legacy",
} as const)

export type SelectedWaitWord =
  | { readonly kind: typeof WaitWordKind.DIRECTORY; readonly word: Int32Array }
  | { readonly kind: typeof WaitWordKind.PARK; readonly word: Int32Array }
  | {
      readonly kind: typeof WaitWordKind.LEGACY
      readonly word: ControlCells | undefined
      readonly mixedSources: boolean
    }

export const WaitProbeKind = objectFreeze({
  READY: "ready",
  PENDING: "pending",
} as const)

interface WaitFsOverride {
  /** Whether to recheck immediately because `fsWord` moved during the probe. */
  readonly recheckChanged?: boolean
  /** Whether `fsWord` should be checked against its pre-probe sample in Branch 2. */
  readonly checkFsWord?: boolean
  /** Whether to park directly on `fsWord` (with bounded recheck) for `FS_COMPLETION`. */
  readonly useFsWake?: boolean
  readonly word: Int32Array
  readonly seq: number
}

type WaitProbeResult<T> =
  | { readonly kind: typeof WaitProbeKind.READY; readonly value: T }
  | {
      readonly kind: typeof WaitProbeKind.PENDING
      /** Optional probe-computed timeout in ms (e.g. Preview 1 multi-clock subscriptions). */
      readonly waitMs?: number
      /** True ONLY when an uncovered/unregistered stream adapter requires 10 ms bounded recheck. */
      readonly hasUnregisteredAdapter?: boolean
      readonly fsOverride?: WaitFsOverride
    }

export const WaitLoopStatus = objectFreeze({
  READY: "ready",
  TIMEOUT: "timeout",
  INTERRUPTED: "interrupted",
} as const)

export type WaitLoopOutcome<T> =
  | { readonly status: typeof WaitLoopStatus.READY; readonly value: T }
  | { readonly status: typeof WaitLoopStatus.TIMEOUT }
  | { readonly status: typeof WaitLoopStatus.INTERRUPTED }

/** Minimal stream contract inspected by `PollWakeTracker` and local-pending rechecks. */
export interface WakeableStream {
  readonly kind: string
  readonly notification?: Int32Array
  registerWake?(wake: Int32Array): (() => void) | void
  hasLocalPending?(): boolean
}

interface TrackedWake {
  readonly stream: WakeableStream
  readonly covered: boolean
  readonly release: (() => void) | undefined
}

export interface PollWakeSyncResult {
  /** True when the sleep word or set of watched stream bindings changed. */
  readonly changed: boolean
  /** True when at least one watched stream has neither a shared notification nor a wake hook. */
  readonly hasUnregisteredAdapter: boolean
}

/**
 * Tracks stream wake registrations across poll passes by live `Stream` identity and sleep word:
 * unchanged bindings reuse their existing registration/token, replaced or closed bindings retire
 * immediately, and newly installed bindings register before the next scan.
 */
export class PollWakeTracker {
  private registeredWord: Int32Array | undefined
  private readonly tracked: TrackedWake[] = []
  private readonly byStream = new MapConstructor<WakeableStream, TrackedWake>()

  sync(chosenWord: Int32Array, liveStreams: readonly WakeableStream[]): PollWakeSyncResult {
    let changed = false
    if (this.registeredWord === undefined || !sameSharedWord(this.registeredWord, chosenWord)) {
      this.clear()
      this.registeredWord = chosenWord
      changed = true
    }
    const liveSet = new SetConstructor<WakeableStream>()
    for (let i = 0; i < liveStreams.length; i++) setAdd(liveSet, liveStreams[i]!)

    // Retire bindings whose descriptor was closed or replaced (e.g. dup2 onto same sleep word).
    let writeIndex = 0
    for (let i = 0; i < this.tracked.length; i++) {
      const entry = this.tracked[i]!
      if (setHas(liveSet, entry.stream)) {
        this.tracked[writeIndex++] = entry
        continue
      }
      changed = true
      mapDelete(this.byStream, entry.stream)
      entry.release?.()
    }
    this.tracked.length = writeIndex

    // Register newly present streams while keeping unchanged streams' tokens intact.
    for (let i = 0; i < liveStreams.length; i++) {
      const stream = liveStreams[i]!
      if (mapHas(this.byStream, stream)) continue
      changed = true
      const shared = sameSharedWord(stream.notification, chosenWord)
      const release = stream.registerWake?.(chosenWord) ?? undefined
      const record: TrackedWake = { stream, covered: shared || release !== undefined, release }
      mapSet(this.byStream, stream, record)
      this.tracked[this.tracked.length] = record
    }

    let hasUnregisteredAdapter = false
    for (let i = 0; i < this.tracked.length; i++) {
      if (!this.tracked[i]!.covered) {
        hasUnregisteredAdapter = true
        break
      }
    }
    return { changed, hasUnregisteredAdapter }
  }

  clear(): void {
    this.registeredWord = undefined
    let firstError: unknown
    let failed = false
    for (let i = this.tracked.length - 1; i >= 0; i--) {
      const entry = this.tracked[i]!
      mapDelete(this.byStream, entry.stream)
      const outcome = releaseTrackedWake(entry.release)
      if (outcome.failed && !failed) {
        failed = true
        firstError = outcome.error
      }
    }
    this.tracked.length = 0
    if (failed) throw firstError
  }
}

function releaseTrackedWake(release: (() => void) | undefined): {
  readonly failed: boolean
  readonly error: unknown
} {
  if (!release) return { failed: false, error: undefined }
  try {
    release()
    return { failed: false, error: undefined }
  } catch (error) {
    rethrowStackExhaustion(error)
    return { failed: true, error }
  }
}

/**
 * Shared Branch 2 (`park`) local-pending recheck for `poll_oneoff` and `runtime_proc.poll`.
 * Respects requested direction (`wantRead`) so readable `signalfd` streams never spin write-only
 * or muted (`FD_STATE`) polls.
 */
export function streamReportsLocalPending(
  stream: WakeableStream,
  wantRead: boolean,
  checkReadiness: () => boolean,
  park: Int32Array | undefined,
): boolean {
  if (stream.hasLocalPending) {
    return wantRead && stream.hasLocalPending()
  }
  const localStream =
    stream.kind === NodeKinds.TERMINAL ||
    (park !== undefined && sameSharedWord(stream.notification, park))
  return localStream ? checkReadiness() : false
}

export interface UnifiedWaitLoopOptions<T> {
  /** Select the active wait word (`directoryWake`, `park`, or legacy single-word fallback). */
  readonly selectWord: () => SelectedWaitWord
  /**
   * Re-sync watched bindings after an empty probe and before parking. Returns `true` when the
   * watched stream set changed mid-scan (e.g. same-word `dup2`), forcing a fresh covered scan.
   */
  readonly syncAfterProbe?: () => boolean
  /** Arm the one-shot `WORD_WATCH_KICK_ARMED` bridge before sampling `directoryWake` (Branch 1). */
  readonly armWatchKick?: () => void
  /** Dedicated per-attachment `EventNotify[eventNotifySlot]` word (sampled before probes in Branch 2). */
  readonly eventNotifyWord?: () => Int32Array | undefined
  /** Direct-socket `NET_WORD_POLL_NOTIFY` word (sampled before probes in Branch 2). */
  readonly netPollNotifyWord?: () => Int32Array | undefined
  /** Optional `FS_COMPLETION` signal word (sampled before probes for `runtime_proc.poll`). */
  readonly fsSignalWord?: Int32Array | undefined
  /**
   * Lock-free local pending check run AFTER sampling `park` in Branch 2.
   * Covers `signalfd` (strictly guarded by `callerSignalClaim === SignalClaim.MAIN`), `TtyTable`,
   * and any park-notified local stream.
   */
  readonly hasParkLocalPending?: () => boolean
  /** Non-blocking fatal check; runs BEFORE every probe and at the sleep boundary. */
  readonly checkFatal?: () => void
  /** Parks while job-stopped; runs BEFORE every probe and at the sleep boundary. */
  readonly parkIfStopped?: () => void
  /** Non-consuming interrupt/signal pending check. */
  readonly isInterrupted?: () => boolean
  /**
   * Probe before looking for a signal, so what is ready wins over one, as on Linux. Set for a wait
   * under a temporary mask, where the signal can stay pending, and for a guest with a signal
   * dispatcher, whose handler runs as the call returns. A guest without one learns of the signal
   * from the interrupted wait, so that wait takes it first.
   */
  readonly readyBeforeSignal?: boolean
  /** Only the opt-in terminal poll may withdraw while parked. */
  readonly sleepDeadline?: SleepDeadline | undefined
  /** Absolute monotonic deadline in nanoseconds (`undefined` for unbounded wait). */
  readonly deadlineNs?: bigint | undefined
  /** Monotonic clock reader in nanoseconds (injectable for tests; defaults to `CLOCK_MONOTONIC`). */
  readonly nowMonoNs?: () => bigint
  /** Probe readiness or perform a consuming attempt; returns `READY` or `PENDING`. */
  readonly probe: (fsSeqBefore: number) => WaitProbeResult<T>
  /** Optional injected shared wait hook; defaults to `controlWait(word, 0, expected, ms)`. */
  readonly wait?: (word: ControlCells, expected: number, ms: number) => void
  /** Fallback sleep used only in legacy mode when no shared word exists. */
  readonly sleep?: (ms: number) => void
  /** Cleanup hook executed unconditionally in `finally` regardless of return or throw. */
  readonly cleanup?: () => void
}

function sameSelectedWord(a: SelectedWaitWord, b: SelectedWaitWord): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === WaitWordKind.LEGACY && b.kind === WaitWordKind.LEGACY) {
    return a.word === b.word && a.mixedSources === b.mixedSources
  }
  return sameSharedWord(a.word, b.word as Int32Array)
}

function resolveRemainingMs(
  probeWaitMs: number | undefined,
  deadlineNs: bigint | undefined,
  readNowNs: () => bigint,
): number {
  let remaining = probeWaitMs ?? Infinity
  if (deadlineNs !== undefined) {
    const remNs = deadlineNs - readNowNs()
    if (remNs <= 0n) return 0
    const dlMs = nextChunkDelayMs(remNs)
    if (dlMs < remaining) remaining = dlMs
  }
  return remaining
}

function parkWord(
  word: ControlCells,
  expected: number,
  ms: number,
  waitFn: UnifiedWaitLoopOptions<unknown>["wait"],
): void {
  if (waitFn) waitFn(word, expected, ms)
  else controlWait(word, 0, expected, ms)
}

function runStopChecks(options: UnifiedWaitLoopOptions<unknown>): void {
  options.checkFatal?.()
  options.parkIfStopped?.()
  options.checkFatal?.()
}

/** Whether a signal ends the wait, once fatal exits and job stops are handled. */
function runBoundaryChecks(options: UnifiedWaitLoopOptions<unknown>): boolean {
  runStopChecks(options)
  return options.isInterrupted?.() === true
}

function runDirectoryPass<T>(
  options: UnifiedWaitLoopOptions<T>,
  selected: Extract<SelectedWaitWord, { readonly kind: typeof WaitWordKind.DIRECTORY }>,
  readNowNs: () => bigint,
): WaitLoopOutcome<T> | undefined {
  // Branch 1 (directoryWake): VFS RPC replies never touch directoryWake, so arm the one-shot
  // watch kick AND sample sleepSeq strictly BEFORE probes.
  options.armWatchKick?.()
  const sleepSeq = controlLoad(selected.word, 0)
  const fsSeqBefore = options.fsSignalWord ? controlLoad(options.fsSignalWord, 0) : 0
  const result = options.probe(fsSeqBefore)
  if (result.kind === WaitProbeKind.READY) {
    return { status: WaitLoopStatus.READY, value: result.value }
  }
  if (runBoundaryChecks(options)) return { status: WaitLoopStatus.INTERRUPTED }
  const remainingMs = resolveRemainingMs(result.waitMs, options.deadlineNs, readNowNs)
  if (remainingMs <= 0) return { status: WaitLoopStatus.TIMEOUT }
  if (!sameSelectedWord(selected, options.selectWord())) return undefined
  if (options.syncAfterProbe?.()) return undefined
  const fsOverride = result.fsOverride
  if (fsOverride?.recheckChanged) return undefined
  const useFsWake = fsOverride?.useFsWake === true
  const sleepWord = useFsWake ? fsOverride.word : selected.word
  const expected = useFsWake ? fsOverride.seq : sleepSeq
  const capMs =
    result.hasUnregisteredAdapter || useFsWake
      ? Math.min(remainingMs, UNREGISTERED_ADAPTER_RECHECK_MS)
      : remainingMs
  parkWord(sleepWord, expected, capMs, options.wait)
  return undefined
}

function parkWakeChanged<T>(
  options: UnifiedWaitLoopOptions<T>,
  selected: Extract<SelectedWaitWord, { readonly kind: typeof WaitWordKind.PARK }>,
  evWordBefore: Int32Array | undefined,
  preEventSeq: number,
  netWordBefore: Int32Array | undefined,
  preNetSeq: number,
  fsSeqBefore: number,
  fsOverride: WaitFsOverride | undefined,
): boolean {
  const evWordAfter = options.eventNotifyWord?.()
  if (evWordAfter && (!evWordBefore || controlLoad(evWordAfter, 0) !== preEventSeq)) return true
  const netWordAfter = options.netPollNotifyWord?.()
  if (netWordAfter && (!netWordBefore || controlLoad(netWordAfter, 0) !== preNetSeq)) return true
  if (options.hasParkLocalPending?.()) return true
  if (!sameSelectedWord(selected, options.selectWord())) return true
  if (options.syncAfterProbe?.()) return true
  if (fsOverride?.recheckChanged) return true
  return Boolean(
    options.fsSignalWord &&
    fsOverride?.checkFsWord &&
    controlLoad(options.fsSignalWord, 0) !== fsSeqBefore,
  )
}

type PassStep<T> =
  | { readonly done: true; readonly outcome: WaitLoopOutcome<T> }
  | {
      readonly done: false
      readonly remainingMs: number
      readonly result: Extract<WaitProbeResult<T>, { readonly kind: typeof WaitProbeKind.PENDING }>
    }

function probeAndResolveRemaining<T>(
  options: UnifiedWaitLoopOptions<T>,
  fsSeqBefore: number,
  readNowNs: () => bigint,
): PassStep<T> {
  const result = options.probe(fsSeqBefore)
  if (result.kind === WaitProbeKind.READY) {
    return { done: true, outcome: { status: WaitLoopStatus.READY, value: result.value } }
  }
  if (runBoundaryChecks(options)) {
    return { done: true, outcome: { status: WaitLoopStatus.INTERRUPTED } }
  }
  const remainingMs = resolveRemainingMs(result.waitMs, options.deadlineNs, readNowNs)
  if (remainingMs <= 0) {
    return { done: true, outcome: { status: WaitLoopStatus.TIMEOUT } }
  }
  return { done: false, remainingMs, result }
}

function runParkPass<T>(
  options: UnifiedWaitLoopOptions<T>,
  selected: Extract<SelectedWaitWord, { readonly kind: typeof WaitWordKind.PARK }>,
  readNowNs: () => bigint,
): WaitLoopOutcome<T> | undefined {
  // Branch 2 (park): sample EventNotify and NET_WORD_POLL_NOTIFY strictly BEFORE probes.
  const evWordBefore = options.eventNotifyWord?.()
  const preEventSeq = evWordBefore ? controlLoad(evWordBefore, 0) : 0
  const netWordBefore = options.netPollNotifyWord?.()
  const preNetSeq = netWordBefore ? controlLoad(netWordBefore, 0) : 0
  const fsSeqBefore = options.fsSignalWord ? controlLoad(options.fsSignalWord, 0) : 0
  const step = probeAndResolveRemaining(options, fsSeqBefore, readNowNs)
  if (step.done) return step.outcome
  const { remainingMs, result } = step
  options.sleepDeadline?.arm()
  // Sample park AFTER probes so VFS/net RPC reply bumps during probes never cause self-waking spins.
  const sleepSeq = controlLoad(selected.word, 0)
  // Post-sample seq-cst Dekker re-checks for every park-only publisher:
  if (
    parkWakeChanged(
      options,
      selected,
      evWordBefore,
      preEventSeq,
      netWordBefore,
      preNetSeq,
      fsSeqBefore,
      result.fsOverride,
    )
  ) {
    return undefined
  }
  if (runBoundaryChecks(options)) return { status: WaitLoopStatus.INTERRUPTED }
  const useFsWake = result.fsOverride?.useFsWake === true
  const sleepWord = useFsWake ? result.fsOverride!.word : selected.word
  const expected = useFsWake ? result.fsOverride!.seq : sleepSeq
  const capMs =
    result.hasUnregisteredAdapter || useFsWake
      ? Math.min(remainingMs, UNREGISTERED_ADAPTER_RECHECK_MS)
      : remainingMs
  const delay = options.sleepDeadline?.beforePark(capMs) ?? capMs
  if (typeof delay !== "number") throw delay
  parkWord(sleepWord, expected, delay, options.wait)
  return undefined
}

function runLegacyPass<T>(
  options: UnifiedWaitLoopOptions<T>,
  selected: Extract<SelectedWaitWord, { readonly kind: typeof WaitWordKind.LEGACY }>,
  readNowNs: () => bigint,
): WaitLoopOutcome<T> | undefined {
  const sleepSeq = selected.word ? controlLoad(selected.word, 0) : 0
  const fsSeqBefore = options.fsSignalWord ? controlLoad(options.fsSignalWord, 0) : 0
  const step = probeAndResolveRemaining(options, fsSeqBefore, readNowNs)
  if (step.done) return step.outcome
  const { remainingMs, result } = step
  const fsOverride = result.fsOverride
  if (fsOverride?.recheckChanged) return undefined
  const useFsWake = fsOverride?.useFsWake === true
  const bounded = selected.mixedSources || result.hasUnregisteredAdapter === true || useFsWake
  const waitMs = bounded ? Math.min(remainingMs, UNREGISTERED_ADAPTER_RECHECK_MS) : remainingMs
  if (useFsWake) {
    parkWord(fsOverride.word, fsOverride.seq, waitMs, options.wait)
    return undefined
  }
  if (selected.word) {
    parkWord(selected.word, sleepSeq, waitMs, options.wait)
    return undefined
  }
  options.sleep?.(waitMs)
  return undefined
}

/**
 * Shared Dekker-verified wait loop for `poll_oneoff`, `runtime_proc.poll`, blocking
 * `eventfd`/`timerfd`/`signalfd` I/O, and `epoll_pwait`.
 */
export function runUnifiedWaitLoop<T>(options: UnifiedWaitLoopOptions<T>): WaitLoopOutcome<T> {
  const readNowNs = options.nowMonoNs ?? (() => nowNs(CLOCK_MONOTONIC))
  try {
    for (;;) {
      if (options.readyBeforeSignal) runStopChecks(options)
      else if (runBoundaryChecks(options)) return { status: WaitLoopStatus.INTERRUPTED }
      const selected = options.selectWord()
      let outcome: WaitLoopOutcome<T> | undefined
      if (selected.kind === WaitWordKind.DIRECTORY) {
        outcome = runDirectoryPass(options, selected, readNowNs)
      } else if (selected.kind === WaitWordKind.PARK) {
        outcome = runParkPass(options, selected, readNowNs)
      } else {
        outcome = runLegacyPass(options, selected, readNowNs)
      }
      if (outcome !== undefined) return outcome
    }
  } finally {
    options.sleepDeadline?.disarm()
    options.cleanup?.()
  }
}
