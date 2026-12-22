import { LifetimeAnchors, lifetimeLocks, type LifetimeArm } from "../../core/lifetime.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import type { MemberLease } from "../../group/state.js"
import type { ProgramBufferMeta } from "../../memory/control.js"
import type { LaunchedTicket } from "../../memory/reservations.js"
import { atomicsWaitAsyncFor } from "../../proc/intrinsics/host.ts"
import { readOutcome, startStatus, type OutcomeWord } from "../../proc/outcome.js"
import { ProcessErrno, ProcessError } from "../../proc/types.js"
import { graphicsLaunchRetention, retainAllocationReceipts } from "../display/launch-retention.js"
import type { GraphicsGrant } from "../display/protocol.js"
import type { GuestOperationBinding, ObservedPreview1Bootstrap } from "../operations/protocol.js"
import { markStart, startMessage, type ProcessStartRecord } from "../process-start.js"
import type { RuntimeWorkerMessage, RuntimeWorkerRequest } from "../worker.js"
import type { ReadyWorkerPool } from "./worker-pool.js"
import {
  clearPipeReservation,
  closeStopAdmission,
  pipeReservationOwner,
  releasesClaimed,
  retireBootstrap,
  stopSectionsLeft,
} from "../../core/control/bootstrap-claim.ts"
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js"
import type { WorkerSource } from "../worker/source.js"
import { CapturedMemoryKind } from "../worker/contracts.js"
import { WorkerMessageType } from "../worker/message-types.js"

/**
 * Caps the grace periods for guest unwind, and for the Worker to leave its pipe reservation and
 * its claimed releases.
 */
const DEFAULT_STOP_UNWIND_MS = 1000

/** A posted sibling may still be loading its script. No guest has to unwind to report its lifetime. */
const SIBLING_BOOTSTRAP_MS = 10_000

export interface WorkerImageOptions {
  /** The grace-period cap; `DEFAULT_STOP_UNWIND_MS` unless a test shortens it. */
  readonly stopUnwindMs?: number
  /**
   * The stop ended the Worker inside its claimed releases: they never ran here. A re-attach
   * cannot reclaim them, because they were claimed; their ring references wait for the process's
   * endpoint revocation at exit, and a terminal hold ends with the replaced image's owner epoch.
   */
  readonly releasesLost?: () => void
}

type ImagePipes = Pick<WorkerPipeBroker, "recoverReservations" | "acknowledgeWorkerStopped">

interface ImageMessages {
  message(data: RuntimeWorkerMessage): void
  error(event: ErrorEvent): void
  pause?(point: Extract<RuntimeWorkerMessage, { type: typeof WorkerMessageType.PAUSE_FORK }>): void
  publicationFailed(error: unknown): void
}

interface GuestExitWatch {
  readonly lifetime: LifetimeAnchors
  ready: boolean
}

/** Lightweight exit observer and ticket settlement callback detached from a stopped `WorkerImage`. */
export interface DetachedWorkerExit {
  readonly observer: Pick<WorkerExitObserver, "whenExited">
  readonly settleTicket: (proven: boolean) => void
}

function createCloseHandlers(
  ref: WeakRef<Worker>,
  onTrustedClose: () => void,
): { readonly onClose: (event: Event) => void; readonly detach: () => void } {
  const onClose = (event: Event) => {
    if (!event.isTrusted) return
    onTrustedClose()
  }
  return {
    onClose,
    detach: () => {
      ref.deref()?.removeEventListener?.("close", onClose)
    },
  }
}

// Keep the asynchronous termination frame (and its strong broker reference) out of the closure.
function pipeExitHandler(brokerRef: WeakRef<ImagePipes>, owner: number) {
  return (proven: boolean) => {
    if (proven) brokerRef.deref()?.acknowledgeWorkerStopped(owner)
  }
}

function ticketSettler(launched: LaunchedTicket | undefined): (proven: boolean) => void {
  return (proven: boolean) => launched?.stopped(proven)
}

/**
 * Tracks one non-group Worker's physical exit proof independently of the live `WorkerImage`,
 * so a pending proof never retains launch state, shared buffers, or process records.
 */
export class WorkerExitObserver {
  private outcome: boolean | undefined
  private waiters: ((proven: boolean) => void)[] = []
  private watch: GuestExitWatch | undefined
  private watchingClose = false
  private detachClose: (() => void) | undefined
  /** Resolves when the Worker reports its lifetime; every concurrent `awaitIdentified` shares it. */
  private identified: ReturnType<typeof Promise.withResolvers<void>> | undefined

  /** Bun dispatches a trusted `close` event after its Worker realm is destroyed. */
  watchClose(worker: Worker): void {
    if (!bunWorkers || typeof worker.addEventListener !== "function") return
    this.watchingClose = true
    const { onClose, detach } = createCloseHandlers(new WeakRef(worker), () => {
      this.clearClose()
      this.settle(true)
    })
    this.detachClose = detach
    worker.addEventListener("close", onClose)
  }

  /** Whether this observer will see the exit: a Worker that never identified itself has no proof. */
  get provable(): boolean {
    return this.outcome === undefined && (this.watchingClose || this.watch?.ready === true)
  }

  get armed(): boolean {
    return this.watch !== undefined
  }

  /** Whether this observer is watching Bun's trusted close event. */
  get watching(): boolean {
    return this.watchingClose
  }

  /** Whether this observer has already settled its exit outcome. */
  get settled(): boolean {
    return this.outcome !== undefined
  }

  armLifetime(locks: LockManager): LifetimeArm {
    const lifetime = new LifetimeAnchors(locks, "waffle-guest")
    this.watch = { lifetime, ready: false }
    return lifetime.arm
  }

  identify({ name, client }: WorkerLifetimeReply): void {
    const watch = this.watch
    if (!watch || watch.lifetime.arm.exit !== name || watch.ready) return
    this.identified?.resolve()
    this.identified = undefined
    if (!client) {
      this.releaseWatch()
      return
    }
    watch.ready = true
    watch.lifetime.identify(client)
    watch.lifetime.awaitExit(
      () => this.settle(true),
      () => this.settle(false),
      false,
    )
  }

  /**
   * Filesystem quiescence, sibling stop and termination join one wait. The first caller sets
   * the deadline. Expiry lets retirement proceed but never identifies the Worker or proves exit.
   */
  awaitIdentified(boundMs: number): Promise<void> | undefined {
    if (!this.watch || this.watch.ready) return undefined
    if (this.identified) return this.identified.promise
    const wait = (this.identified = Promise.withResolvers<void>())
    const cap = setTimeout(wait.resolve, boundMs)
    void wait.promise.then(() => clearTimeout(cap))
    return wait.promise
  }

  /**
   * An unused spare cannot enter a guest. If it never identified itself, count every
   * client queued on its private anchors, as for a cancelled lifetime before entry.
   */
  expectIdleExit(stopped: unknown): void {
    const watch = this.watch
    if (!watch || watch.ready) return this.expectExit(true, false, stopped)
    watch.lifetime.awaitExit(
      () => this.settle(true),
      () => this.settle(false),
    )
    watch.lifetime.expectExit(stopped)
  }

  /**
   * The page took the Worker's claim first, so the Worker can never use what it was sent. Whatever
   * it queued before it was stopped is still waited out. One that queued nothing, or was refused a
   * name, has nothing left to do.
   */
  expectClosedExit(stopped: unknown): void {
    if (!this.watch && !this.watchingClose) return this.settle(true)
    this.expectIdleExit(stopped)
  }

  /** `stopped` is what the Worker's `terminate()` returned; see `LifetimeAnchors.expectExit`. */
  expectExit(posted: boolean, grouped: boolean, stopped?: unknown): void {
    if (this.outcome !== undefined) return
    if (!posted) {
      this.releaseWatch()
      this.settle(true)
      return
    }
    const watch = this.watch
    if (!grouped && watch?.ready) {
      watch.lifetime.expectExit(stopped)
      return
    }
    if (bunWorkers) {
      if (!this.watchingClose) this.settle(false)
      return
    }
    if (grouped) {
      this.releaseWatch()
      this.settle(false)
      return
    }
    this.releaseWatch()
    this.settle(false)
  }

  /**
   * Run `callback` once this Worker's physical exit is proven (`true`) or unprovable (`false`).
   * Native `terminate()` returning is never proof on its own.
   */
  whenExited(callback: (proven: boolean) => void): void {
    if (this.outcome !== undefined) {
      callback(this.outcome)
      return
    }
    this.waiters.push(callback)
  }

  releaseWatch(): void {
    this.watch?.lifetime.release()
    this.watch = undefined
    // No lifetime is left to report: nothing waits for one.
    this.identified?.resolve()
    this.identified = undefined
  }

  cancel(): void {
    this.releaseWatch()
    this.clearClose()
    this.waiters = []
  }

  private clearClose(): void {
    const detach = this.detachClose
    this.detachClose = undefined
    detach?.()
  }

  private settle(proven: boolean): void {
    if (this.outcome !== undefined) return
    this.outcome = proven
    this.releaseWatch()
    this.clearClose()
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter(proven)
  }
}

/**
 * Wait, within `boundMs`, until a Worker whose stop admission closed in `state` has left its
 * pipe reservation and its claimed releases. Either may still be open when the bound runs out.
 */
async function leaveStopSections(
  claim: Int32Array<SharedArrayBuffer>,
  inSection: number,
  boundMs: number,
): Promise<void> {
  let state = inSection
  const deadline = performance.now() + boundMs
  while (!stopSectionsLeft(state)) {
    const remaining = deadline - performance.now()
    if (remaining <= 0) return
    await atomicsWaitAsyncFor(claim, 0, state, remaining).value
    state = Atomics.load(claim, 0)
  }
}

/** Tracks a failure observed while an already-running Worker waits between owners. */
export interface InterimWorkerState {
  failure?: { readonly error: unknown }
}

/** A Worker that already runs, with its exit proof. */
export interface PreparedWorker {
  readonly worker: Worker
  readonly exit: WorkerExitObserver
  /** What the Worker's exit settles, if it is charged before its launch. */
  readonly charge?: LaunchedTicket
  /** Failure recorded during handoff before the next owner installs its own handlers. */
  readonly interim?: InterimWorkerState
}

/** Distinguishes a prepared Worker bundle from a freshly constructed raw `Worker`. */
export function isPreparedWorker(value: Worker | PreparedWorker): value is PreparedWorker {
  return "worker" in value && "exit" in value && value.exit instanceof WorkerExitObserver
}

/**
 * Installs continuous interim `onmessage` and `onerror` handlers across a Worker handoff so
 * lifetime reports keep reaching `exit` and unexpected messages or errors are never lost,
 * even when `exit.provable` is already true.
 */
export function installInterimWorkerHandlers(
  worker: Worker,
  exit: WorkerExitObserver,
  state: InterimWorkerState = {},
): InterimWorkerState {
  worker.onmessage = ({ data }: MessageEvent<RuntimeWorkerMessage>) => {
    if (isWorkerLifetimeReply(data)) {
      exit.identify(data)
      return
    }
    state.failure ??= {
      error: new ProcessError(ProcessErrno.IO, "Worker posted before publication"),
    }
  }
  worker.onerror = (event) => {
    event.preventDefault()
    state.failure ??= {
      error: event.error ?? new Error(event.message || "Worker failed before publication"),
    }
  }
  return state
}

function resolveConstructedWorker(
  pool: ReadyWorkerPool,
  source: WorkerSource,
  prepared: PreparedWorker | Worker | undefined,
  ready: PreparedWorker | undefined,
): Worker {
  if (ready) return ready.worker
  if (prepared && !isPreparedWorker(prepared)) return prepared
  return pool.take(source)
}

/** Owns one native Worker and the allocation receipt for that image. */
export class WorkerImage {
  #start?: ProcessStartRecord
  #memory?: BigInt64Array
  #claim?: Int32Array<SharedArrayBuffer>
  #outcome?: OutcomeWord
  #pipes?: ImagePipes
  #worker?: Worker
  #launched?: LaunchedTicket
  #guestEnded = false
  /** The guest ran out of stack and its Worker runs nothing more, so no section will be left. */
  #faulted = false
  #posted = false
  /** A preload already owns its exit proof, even if the later guest post fails. */
  #preloaded = false
  /** Error observed between construct() and publish(), even if exit was already provable. */
  #interim?: InterimWorkerState
  #retiredUnstarted = false
  /** A cancelled wake that lost its claim: see `retireWake`. */
  #closed = false
  /** Its thread's end was proven: only the Worker is left to stop. */
  #threadEnded = false
  #grouped = false
  #exit = new WorkerExitObserver()
  readonly #reservationOwner: number
  /** The one native terminate() of this Worker, started early or by the stop path. */
  #ended?: Promise<void>
  /** What that terminate() returned: a host such as Node reports the thread's end with it. */
  #stopped?: unknown
  #endGuest?: () => void
  readonly #stopUnwindMs: number
  readonly #releasesLost: (() => void) | undefined

  constructor(
    start: ProcessStartRecord,
    memory: BigInt64Array,
    claim: Int32Array<SharedArrayBuffer>,
    outcome: OutcomeWord | undefined,
    pipes: ImagePipes,
    options: WorkerImageOptions = {},
  ) {
    this.#stopUnwindMs = options.stopUnwindMs ?? DEFAULT_STOP_UNWIND_MS
    this.#releasesLost = options.releasesLost
    this.#start = start
    this.#memory = memory
    this.#claim = claim
    this.#outcome = outcome
    this.#pipes = pipes
    this.#reservationOwner = pipeReservationOwner(claim)
  }

  construct(
    pool: ReadyWorkerPool,
    source: WorkerSource,
    commit: () => LaunchedTicket,
    graphics: GraphicsGrant | undefined,
    report: (error: unknown) => void,
    prepared?: PreparedWorker | Worker,
  ): void {
    const ready = prepared && isPreparedWorker(prepared) ? prepared : undefined
    let preFailure: unknown
    let hasPreFailure = false
    if (ready && (ready.interim?.failure || ready.exit.settled)) {
      preFailure =
        ready.interim?.failure?.error ??
        new ProcessError(ProcessErrno.IO, "Worker ended before construction")
      hasPreFailure = true
      if (!ready.charge) {
        pool.stopUnassigned(ready)
        throw preFailure
      }
    }
    const worker = (this.#worker = resolveConstructedWorker(pool, source, prepared, ready))
    if (ready) {
      this.#preloaded = true
      this.#exit = ready.exit
      this.#launched = ready.charge
    } else this.#exit.watchClose(worker)
    this.#interim = installInterimWorkerHandlers(
      worker,
      this.#exit,
      hasPreFailure ? { failure: { error: preFailure } } : {},
    )
    if (this.#start) markStart(this.#start, "worker-constructed")
    const launched = (this.#launched = commit())
    if (graphics)
      retainAllocationReceipts(worker, launched, graphicsLaunchRetention(graphics), report)
  }

  publish(
    request: RuntimeWorkerRequest,
    group: ReturnType<MemberLease["launch"]> | undefined,
    operations: GuestOperationBinding | undefined,
    events: ImageMessages,
  ): void {
    const worker = this.#worker
    if (!worker) throw new Error("Worker image has no acquired worker")
    const start = this.#start
    const memory = this.#memory
    const outcome = this.#outcome
    if (!start || !memory || (!outcome && !request.continuation?.restore))
      throw new Error("Worker image live state was cleared")
    const interimFailure = this.#interimFailure()
    if (interimFailure) {
      if (!this.#preloaded) this.#exit.releaseWatch()
      events.publicationFailed(interimFailure.error)
      throw interimFailure.error
    }
    this.#interim = undefined
    this.#grouped = group !== undefined
    const published = this.armLifetime(request, group)
    worker.onmessage = ({ data }: MessageEvent<RuntimeWorkerMessage>) => {
      if (isWorkerLifetimeReply(data)) {
        this.#exit.identify(data)
        return
      }
      if (data?.type === WorkerMessageType.PAUSE_FORK) {
        events.pause?.(data)
        return
      }
      if (this.#outcome) startMessage(start, data, memory, this.#outcome)
      if (guestFinished(data?.type)) this.endGuest()
      if (data?.type === WorkerMessageType.CLEANUP_ERROR && data.faulted) this.#faulted = true
      events.message(data)
    }
    worker.onerror = (event) => {
      this.endGuest()
      events.error(event)
    }
    try {
      if (outcome && readOutcome(outcome))
        throw new ProcessError(ProcessErrno.SRCH, "process exited before worker publication")
      const ports: Transferable[] = [published.filesystem.port]
      const memory = published.continuation?.restore?.snapshot.memory
      if (memory) {
        ports.push(memory.data)
        if (memory.kind === CapturedMemoryKind.SPARSE) ports.push(memory.indices.buffer)
      }
      if (published.notifications) ports.push(published.notifications.port)
      if (published.network) ports.push(published.network.port)
      if (published.socketLane) ports.push(published.socketLane.port)
      if (published.graphics) ports.push(published.graphics.port)
      if (published.audio) ports.push(published.audio.port)
      if (published.media) ports.push(published.media.port)
      if (published.processOwner) {
        ports.push(published.processOwner.attachments)
        if (published.processOwner.kick) ports.push(published.processOwner.kick)
      }
      const bootstrap: RuntimeWorkerRequest | ObservedPreview1Bootstrap = operations
        ? [published, operations]
        : published
      worker.postMessage(bootstrap, group ? ports.concat(group.transfer) : ports)
      this.#posted = true
      markStart(start, "start-posted")
    } catch (error) {
      if (!this.#preloaded) this.#exit.releaseWatch()
      events.publicationFailed(error)
      throw error
    }
  }

  /** The test that terminates a captured parent owns the same native stop as retirement. */
  interrupt(): Promise<void> {
    if (!this.#worker) return Promise.resolve()
    return this.endWorker(this.#worker)
  }

  get posted(): boolean {
    return this.#posted
  }

  adopt(outcome: OutcomeWord): void {
    this.#outcome = outcome
  }

  get acquired(): boolean {
    return this.#worker !== undefined
  }

  /** Whether its Worker is `worker`. */
  runs(worker: object): boolean {
    return this.#worker === worker
  }

  /** Whether the Worker's exit, whenever it comes, will be proven. */
  get exitProvable(): boolean {
    return this.#exit.provable
  }

  /**
   * Give the Worker of an ended thread to the next launch, with the observer of its exit. This
   * image has nothing left to stop.
   */
  handOver(): PreparedWorker {
    const worker = this.#worker
    if (!worker || !this.#threadEnded) throw new Error("Worker image has no idle Worker")
    this.#worker = undefined
    this.clearLiveState()
    return { worker, exit: this.#exit }
  }

  get guestEnded(): boolean {
    return this.#guestEnded
  }

  controlAllocated(buffer: SharedArrayBuffer, meta?: ProgramBufferMeta): void {
    this.#launched?.controlAllocated(buffer, meta)
  }

  /** A positive execution-stop witness, independent of the return from terminate(). */
  exitProof(): Promise<boolean> {
    return new Promise((resolve) => this.#exit.whenExited(resolve))
  }

  /**
   * Detaches the exit observer and ticket settlement callback so a pending exit proof keeps
   * only lightweight accounting data, never this live image or its shared buffers.
   */
  detachExitObserver(): DetachedWorkerExit {
    const launched = this.#launched
    this.#launched = undefined
    return {
      observer: this.#exit,
      settleTicket: ticketSettler(launched),
    }
  }

  stopFailed(errors: readonly unknown[]): void {
    this.#exit.cancel()
    const launched = this.#launched
    this.#launched = undefined
    this.#worker = undefined
    this.clearLiveState()
    launched?.failed(errors)
  }

  /**
   * Terminates a Worker that was handed its bootstrap but has not claimed it, so it never
   * starts, and reports whether this image was retired that way. Firefox never finishes
   * terminating a Worker that handles a transferred MessagePort whose peer already closed: the
   * port waits forever to entangle. The broker calls this before it releases the peer of any
   * port the bootstrap carried. A Worker that claimed its bootstrap already holds its ports
   * and may be inside a section, so it keeps the fenced stop.
   */
  retireUnstarted(): boolean {
    if (this.#retiredUnstarted) return true
    const worker = this.#worker
    const claim = this.#claim
    if (!worker || !claim || !this.#posted || !retireBootstrap(claim)) return false
    this.#retiredUnstarted = true
    // terminate() awaits this same termination and keeps its failure accounting.
    void this.endWorker(worker).catch(() => {})
    return true
  }

  /**
   * Cancels a hidden wake. A waking Worker names itself before it claims, so there are two cases.
   * Unclaimed, it can never run, and that settles its exit once it is stopped. Claimed, its name is
   * already on the way, and its own locks prove the exit.
   */
  retireWake(): void {
    this.#closed = this.retireUnstarted()
    if (!this.#closed) void this.#exit.awaitIdentified(SIBLING_BOOTSTRAP_MS)
  }

  /**
   * A sibling's bootstrap carries the process backing. Wait for its lifetime report on the
   * startup deadline before detaching any peer. If the ports are still unclaimed, retire the
   * image synchronously. An unidentified exit still earns no unmapping proof.
   */
  async settleBootstrap(): Promise<void> {
    const identifying = this.#exit.awaitIdentified(SIBLING_BOOTSTRAP_MS)
    if (identifying) await identifying
    this.retireUnstarted()
  }

  /**
   * The image's thread ended for good while its Worker lives on: release now what only a thread can
   * hold, so nothing of it waits for the Worker's exit. Nothing is left running to leave a section.
   * What the thread posted on its attachment port is only late, not lost, until the Worker stops.
   */
  endThread(): void {
    if (this.#threadEnded) return
    const claim = this.#claim!
    const pipes = this.#pipes!
    closeStopAdmission(claim)
    this.#threadEnded = true
    this.releaseSections(claim, pipes)
    pipes.acknowledgeWorkerStopped(this.#reservationOwner)
  }

  async terminate(
    replacing: boolean,
    group: MemberLease | undefined,
    signalStop: () => void,
    attachments?: StopDrain,
  ): Promise<void> {
    const worker = this.#worker
    if (!worker) {
      if (!this.#posted) this.#exit.expectExit(false, this.#grouped)
      this.clearLiveState()
      return
    }
    const claim = this.#claim!
    const pipes = this.#pipes!
    const running = !this.#threadEnded
    let ended: Promise<void> | undefined
    // A busy Wasm thread cannot reliably be terminated on iOS Safari. Select SIGKILL
    // and allow bounded unwind first. Exec replacement stops the image without ending
    // the process. See "Stop polling" in docs/host-abi.md.
    if (!replacing && running) {
      signalStop()
      const unwinding = this.guestUnwound(group)
      if (unwinding) await unwinding
    }
    // Ended before it reports its lifetime, a posted Worker's exit stays unproven for good.
    const identifying =
      this.#retiredUnstarted || (!this.#posted && this.#preloaded)
        ? undefined
        : this.#exit.awaitIdentified(this.#stopUnwindMs)
    if (identifying) await identifying
    try {
      // A Worker inside neither section is ended in this same turn.
      const inSection = running ? closeStopAdmission(claim) : undefined
      if (inSection !== undefined && !this.#faulted)
        await leaveStopSections(claim, inSection, this.#stopUnwindMs)
      const draining = attachments?.drain()
      if (draining) await draining
      ended = this.endWorker(worker)
    } finally {
      group?.stopRequested(this.#stopped)
    }
    await ended
    attachments?.terminated()
    worker.onmessage = null
    worker.onerror = null
    this.#worker = undefined
    if (running) this.releaseSections(claim, pipes)
    if (this.#closed) this.#exit.expectClosedExit(this.#stopped)
    else if (!this.#posted && this.#preloaded) this.#exit.expectIdleExit(this.#stopped)
    else this.#exit.expectExit(this.#posted, this.#grouped, this.#stopped)
    if (running && this.#posted && this.#reservationOwner > 0)
      this.#exit.whenExited(pipeExitHandler(new WeakRef(pipes), this.#reservationOwner))
    this.clearLiveState()
  }

  /**
   * Give back what the thread held when it stopped inside one of its two sections. A stop that
   * overlaps another one brings its own `claim` and `pipes`, which the image may have cleared.
   */
  private releaseSections(claim: Int32Array<SharedArrayBuffer>, pipes: ImagePipes): void {
    if (clearPipeReservation(claim)) pipes.recoverReservations(this.#reservationOwner)
    // A lost release is reported on its own; the Worker's exit proof still frees its memory.
    if (releasesClaimed(claim)) this.#releasesLost?.()
  }

  private armLifetime(
    request: RuntimeWorkerRequest,
    group: ReturnType<MemberLease["launch"]> | undefined,
  ): RuntimeWorkerRequest {
    if (group || bunWorkers || this.#exit.armed) return request
    const locks = lifetimeLocks()
    if (!locks) return request
    return { ...request, lifetime: this.#exit.armLifetime(locks) }
  }

  private clearLiveState(): void {
    this.#start = undefined
    this.#memory = undefined
    this.#claim = undefined
    this.#outcome = undefined
    this.#pipes = undefined
    this.#ended = undefined
    this.#stopped = undefined
    this.#endGuest = undefined
    this.#interim = undefined
  }

  #interimFailure(): { readonly error: unknown } | undefined {
    if (this.#interim?.failure) return this.#interim.failure
    if (this.#exit.settled) {
      return { error: new ProcessError(ProcessErrno.IO, "Worker ended before publication") }
    }
    return undefined
  }

  /** Calls the Worker's terminate() once; every caller awaits that one result. */
  private endWorker(worker: Worker): Promise<void> {
    return (this.#ended ??= new Promise<void>((resolve) => {
      const stopped = worker.terminate()
      this.#stopped = stopped
      resolve(stopped)
    }))
  }

  private endGuest(): void {
    this.#guestEnded = true
    this.#endGuest?.()
  }

  private guestEntered(): boolean {
    const outcome = this.#outcome
    if (!outcome) return false
    try {
      return startStatus(outcome) === 0
    } catch {
      return false
    }
  }

  private guestUnwound(group: MemberLease | undefined): Promise<void> | undefined {
    if (this.#guestEnded || this.#retiredUnstarted || !this.guestEntered()) return
    // SIGKILL does not wake a group futex. Close its wait record so a timed or sibling
    // wake before terminate() throws instead of resuming guest code.
    if (group?.closeParked()) return
    const unwound = Promise.withResolvers<void>()
    const cap = setTimeout(unwound.resolve, this.#stopUnwindMs)
    this.#endGuest = unwound.resolve
    return unwound.promise.finally(() => {
      clearTimeout(cap)
      this.#endGuest = undefined
    })
  }
}

/**
 * The image's attachment port around its Worker's terminate(), which in Firefox drops what
 * the Worker posted just before it. `pending` tells whether something the image counted has yet to
 * arrive. `drain` waits for that, bounded, or returns undefined when nothing is missing;
 * `terminated` refuses what never arrived.
 */
export interface StopDrain {
  pending(): boolean
  drain(): Promise<void> | undefined
  terminated(): void
}

function isWorkerLifetimeReply(
  data: RuntimeWorkerMessage | undefined,
): data is WorkerLifetimeReply {
  return typeof data === "object" && data !== null && data.type === WorkerLifetimeType.REPORT
}

/** Messages posted once the guest can no longer run. */
function guestFinished(type: RuntimeWorkerMessage["type"] | undefined): boolean {
  return (
    type === WorkerMessageType.EXIT ||
    type === WorkerMessageType.ERROR ||
    type === WorkerMessageType.CLEANUP_ERROR ||
    type === WorkerMessageType.OBSERVATION_ERROR ||
    type === WorkerMessageType.SLEEP_EXITED ||
    type === WorkerMessageType.WAKE_FAILED ||
    type === WorkerMessageType.THREAD_RETURNED
  )
}
