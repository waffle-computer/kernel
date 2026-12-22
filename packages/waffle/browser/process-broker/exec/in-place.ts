import { PARK_LANE_BYTES } from "../../../core/control/park-lane.js"
import { WorkerLifetimeType, type WorkerLifetimeReply } from "../../../core/worker-exit-lock.js"
import {
  moduleMemoryDeclarations,
  sharedMemoryModuleDeclaration,
  type MemoryDeclaration,
} from "../../../memory/declarations.js"
import type {
  AttachHeadroom,
  BufferCharge,
  RuntimeReservations,
} from "../../../memory/reservations.js"
import { EXEC_COMPLETION_BYTES } from "../../../proc/exec.js"
import { sharedArrayBufferMaxByteLength } from "../../../proc/intrinsics/host.js"
import { OWNER_BODY_MAX_BYTES, OWNER_LANE_BYTES } from "../../../proc/owner/lane.js"
import type { ResolvedExecutable } from "../../../proc/registry.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"
import { NET_LANE_BYTES } from "../../net/socket-lane-layout.js"
import { TERMINAL_OUTPUT_BUFFER_BYTES } from "../../terminal-output.js"
import type { RuntimeWorkerMessage } from "../../worker/contracts.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import { filesystemIdentity } from "../descriptor-transport.js"
import type { MainWorkerRecord } from "../image-records.js"
import {
  installInterimWorkerHandlers,
  type PreparedWorker,
  type WorkerExitObserver,
} from "../worker-image.js"
import { combineDrains } from "../workers/stop-drain.js"

/** Maximum declared `initialPages` (16 MiB) eligible for single-threaded in-place `execve`. */
const IN_PLACE_EXEC_MAX_INITIAL_PAGES = 256

/** Default grace period for a replaced main Worker to post `EXEC_UNWOUND`. */
export const IN_PLACE_UNWIND_MS = 1000

/** Four-state handoff lifecycle for an in-place exec Worker slot. */
export const InPlaceHandoffState = Object.freeze({
  EMPTY: "empty",
  HELD: "held",
  CLAIMED: "claimed",
  CLOSED: "closed",
} as const)
export type InPlaceHandoffState = (typeof InPlaceHandoffState)[keyof typeof InPlaceHandoffState]

/** Tracks both mappers (guest Worker + `SharedRelay` Worker) of a 12-byte notification state SAB. */
export interface NotificationStateHold {
  settleGuest(proven: boolean): void
  abortUnposted(): void
  expose(): void
}

/** Tracks a main image's guest-only control buffers (`memory`, `claim`, `execCompletion`). */
export interface ImageControlHold {
  expose(): void
  releaseUnposted(): void
  settle(proven: boolean): void
}

/** The stop of an ended main Worker. Its charges settle with `exited`, however late that is. */
export interface EndedWorkerStop {
  /** Settles once the host took the stop, or rejects if it refused. The Worker may still run. */
  readonly stopped: Promise<void>
  /** Settles once the Worker is proven gone and its slot is free, which may never happen. */
  readonly exited: Promise<void>
}

/** An ended main Worker transferred into an in-place reservation slot between images. */
interface HeldIdleWorker {
  readonly prepared: PreparedWorker
  readonly workerRecord: MainWorkerRecord
  readonly stopIdle: () => EndedWorkerStop
  readonly stopIdleWatch: () => void
}

/** Closure-owned 4-state handoff slot independent of `WorkerAdmissions.reserved` WeakMap state. */
export interface InPlaceHandoff {
  readonly state: InPlaceHandoffState
  readonly sourcePid: number
  readonly sourceGeneration: number
  readonly rootPid: number
  canReuse(): boolean
  holdTerminalBudget(): void
  releaseTerminalBudget(): void
  acceptIdle(idle: HeldIdleWorker): boolean
  claimIdle():
    | { readonly prepared: PreparedWorker; readonly workerRecord: MainWorkerRecord }
    | undefined
  expose(): void
  /**
   * Gives the Worker up, so the launch gets another one. The memory promised to that launch stays
   * with it. Returns what `EndedWorkerStop.exited` does, or undefined once no Worker is leaving.
   */
  evictForExposure(): Promise<void> | undefined
  failIdle(error: unknown): void
  /** Ends the reservation. Settles as `EndedWorkerStop.stopped` does, without waiting for an exit. */
  close(): Promise<void>
}

export function createMainWorkerRecord(physicalKey: object = {}): MainWorkerRecord {
  return {
    physicalKey,
    mappedBytes: 0,
    earlierBytes: 0,
    largestGeneration: 0,
    charges: [],
    expose: [],
    late: [],
  }
}

/**
 * Holds deferred `BufferCharge`s for a main image's guest-only control buffers (`memory` 8 B,
 * `claim` 4 B, `execCompletion` 4,108 B) until the physical main Worker proves exit (or releases
 * them directly if startup aborts before posting to any Worker).
 */
export function createImageControlHold(
  reservations: RuntimeReservations,
  buffers: readonly SharedArrayBuffer[],
  onSettled?: (hold: ImageControlHold) => void,
): ImageControlHold {
  const charges: BufferCharge[] = []
  for (const buffer of buffers) {
    const charge = reservations.charge("control", buffer)
    if (!charge) continue
    charge.defer()
    charges.push(charge)
  }
  let exposed = false
  let settled = false

  const hold: ImageControlHold = {
    expose(): void {
      if (settled) return
      exposed = true
      for (const charge of charges) charge.expose()
    },
    releaseUnposted(): void {
      if (settled) return
      settled = true
      for (const charge of charges) {
        charge.undefer()
        charge.release()
      }
      onSettled?.(hold)
    },
    settle(proven: boolean): void {
      if (settled) return
      settled = true
      for (const charge of charges) {
        if (!proven) {
          charge.unproven()
          continue
        }
        charge.undefer()
        if (!exposed) charge.release()
      }
      onSettled?.(hold)
    },
  }
  return hold
}

/**
 * Holds a deferred `BufferCharge` for `notifications.state.buffer` (12 B) until BOTH the guest
 * Worker's physical exit AND the `SharedRelay` Worker's actual physical exit settle cleanly.
 * Marks permanent `unproven()` debt if either stop is unproven or fails. When exposed (custom
 * `workers.notification` or `!processesPrivate()`), undefers after both proofs without releasing
 * directly so finalization receipts settle it.
 */
export function createNotificationStateHold(
  charge: BufferCharge | undefined,
  relayStopped: Promise<boolean>,
  initiallyExposed = false,
  onSettled?: (hold: NotificationStateHold) => void,
): NotificationStateHold {
  if (!charge) {
    return {
      settleGuest: () => {},
      abortUnposted: () => {},
      expose: () => {},
    }
  }
  let exposed = initiallyExposed
  if (exposed) charge.expose()
  charge.defer()
  let guestDone = false
  let guestProven = false
  let relayDone = false
  let relayProven = false
  let settled = false

  const tryFinish = (): void => {
    if (settled) return
    if ((guestDone && !guestProven) || (relayDone && !relayProven)) {
      settled = true
      charge.unproven()
      onSettled?.(hold)
      return
    }
    if (!guestDone || !relayDone) return
    settled = true
    charge.undefer()
    if (!exposed) charge.release()
    onSettled?.(hold)
  }

  const hold: NotificationStateHold = {
    settleGuest(proven: boolean): void {
      if (guestDone) return
      guestDone = true
      guestProven = proven
      tryFinish()
    },
    abortUnposted(): void {
      if (guestDone) return
      guestDone = true
      guestProven = true
      tryFinish()
    },
    expose(): void {
      exposed = true
      charge.expose()
    },
  }

  void relayStopped.then(
    (proven) => {
      relayDone = true
      relayProven = proven
      tryFinish()
    },
    () => {
      relayDone = true
      relayProven = false
      tryFinish()
    },
  )

  return hold
}

/** True when a module declared exactly one defined private memory with `initialPages <= 256`. */
export function hasEligibleInPlacePrivateMemory(
  memories: readonly MemoryDeclaration[] | undefined,
): boolean {
  if (!memories || memories.length !== 1) return false
  const memory = memories[0]!
  return (
    memory.kind === "private" &&
    memory.origin === "defined" &&
    memory.initialPages <= IN_PLACE_EXEC_MAX_INITIAL_PAGES
  )
}

/**
 * Eligibility condition 3: built-in Preview 1 private-memory Wasm target with a known single
 * defined private memory and `initialPages <= 256` (16 MiB).
 */
export function isInPlaceTargetEligible(
  resolved: ResolvedExecutable,
): resolved is Extract<ResolvedExecutable, { kind: "module" }> {
  if (resolved.kind !== "module" || resolved.execution?.preview1 !== true) return false
  if (sharedMemoryModuleDeclaration(resolved.module)) return false
  return hasEligibleInPlacePrivateMemory(moduleMemoryDeclarations(resolved.module))
}

export interface ExpectedInPlaceBytesInput {
  readonly workerRecord: MainWorkerRecord | undefined
  readonly transport: WorkerProcessTransport
  readonly hasOwner: boolean
  readonly needsSocketLane: boolean
  readonly companionTransferBytes: number
  readonly sleepBytes?: number
  readonly limit: number
}

/** Predicts the next generation's tracked SAB bytes from known launch buffers and `largestGeneration`. */
export function expectedInPlaceNextBytes({
  workerRecord,
  transport,
  hasOwner,
  needsSocketLane,
  companionTransferBytes,
  sleepBytes = 0,
  limit,
}: ExpectedInPlaceBytesInput): number {
  let known =
    sharedArrayBufferMaxByteLength(filesystemIdentity(transport).sab) +
    PARK_LANE_BYTES +
    EXEC_COMPLETION_BYTES +
    sleepBytes +
    companionTransferBytes
  known += TERMINAL_OUTPUT_BUFFER_BYTES
  if (hasOwner) known += OWNER_LANE_BYTES + OWNER_BODY_MAX_BYTES
  if (needsSocketLane) known += NET_LANE_BYTES
  const currentGeneration = workerRecord ? workerRecord.mappedBytes - workerRecord.earlierBytes : 0
  const observedLargest = Math.max(workerRecord?.largestGeneration ?? 0, currentGeneration)
  return Math.max(known, Math.min(observedLargest, limit / 2))
}

/** True when Worker #1's cumulative tracked `mappedBytes` plus the expected next generation fits. */
export function fitsInPlaceMappedBytes(
  workerRecord: MainWorkerRecord | undefined,
  expectedNext: number,
  limit: number,
): boolean {
  return (workerRecord?.mappedBytes ?? 0) + expectedNext <= limit
}

/** Settles all accumulated prior-generation charges on `record` exactly once. */
export function settleMainWorkerCharges(
  record: MainWorkerRecord | undefined,
  proven: boolean,
): void {
  if (!record) return
  record.expose.length = 0
  for (const settle of record.charges.splice(0)) settle(proven)
}

/** Upgrades all retained prior-generation deferred charges on `record` to externally exposed. */
export function exposeMainWorkerCharges(record: MainWorkerRecord | undefined): void {
  if (!record) return
  for (const expose of record.expose) expose()
}

/**
 * Single idempotent physical stop helper for an ended main Worker, shared by outgoing
 * cancellation/failure and held-slot teardown. Reuses `combineDrains` (`drain()` before
 * `worker.terminate()`, `terminated()` after), and settles every accumulated charge on
 * `record.charges[]` once, with the physical exit proof.
 */
export function createEndedWorkerStop(
  worker: Worker,
  exit: WorkerExitObserver,
  record: MainWorkerRecord,
  onPhysicalExit?: (proven: boolean) => void,
): () => EndedWorkerStop {
  let stop: EndedWorkerStop | undefined
  const terminate = async () => {
    const drain = combineDrains(record.late)
    record.late = []
    const draining = drain.drain()
    if (draining) await draining
    worker.onmessage = null
    worker.onerror = null
    const returned: unknown = worker.terminate()
    if (returned !== undefined) await returned
    drain.terminated()
    const proof = Promise.withResolvers<boolean>()
    exit.whenExited(proof.resolve)
    exit.expectExit(true, false, returned)
    return { proof: proof.promise }
  }
  const settleExit = async (terminated: ReturnType<typeof terminate>) => {
    let proven = false
    try {
      proven = await (await terminated).proof
      if (!proven) throw new Error("reused Worker exit is unproven")
    } finally {
      if (!proven) exit.cancel()
      settleMainWorkerCharges(record, proven)
      onPhysicalExit?.(proven)
    }
  }
  return () => {
    if (stop) return stop
    const terminated = terminate()
    const stopped = terminated.then(() => {})
    const exited = settleExit(terminated)
    // Each caller joins one of the two. The other must not become an unhandled rejection.
    stopped.catch(() => {})
    exited.catch(() => {})
    return (stop = { stopped, exited })
  }
}

function isLifetimeReport(data: RuntimeWorkerMessage | undefined): data is WorkerLifetimeReply {
  return typeof data === "object" && data !== null && data.type === WorkerLifetimeType.REPORT
}

export interface IdleMainWorkerWatch {
  setOnFail(next: (error: unknown) => void): void
  stop(): void
}

/**
 * Installs continuous idle failure monitoring (`onerror`, `IDLE_FAILED`, unexpected messages, and
 * premature exit) across `endLane`, `retirePredecessor`, and the held reservation slot while still
 * forwarding any `WorkerLifetimeType.REPORT` to `exit.identify`.
 */
export function watchIdleMainWorker(
  prepared: PreparedWorker,
  onFail: (error: unknown) => void,
): IdleMainWorkerWatch {
  let active = true
  let handler = onFail
  const fail = (error: unknown): void => {
    if (!active) return
    active = false
    handler(error)
  }
  prepared.worker.onmessage = ({ data }: MessageEvent<RuntimeWorkerMessage>) => {
    if (isLifetimeReport(data)) {
      prepared.exit.identify(data)
      return
    }
    if (data?.type === WorkerMessageType.IDLE_FAILED) {
      fail(new ProcessError(ProcessErrno.IO, `idle exec Worker failed: ${data.message}`))
      return
    }
    fail(new ProcessError(ProcessErrno.IO, "idle exec Worker posted unexpected message"))
  }
  prepared.worker.onerror = (event) => {
    event.preventDefault()
    fail(
      event.error ?? new ProcessError(ProcessErrno.IO, event.message || "idle exec Worker failed"),
    )
  }
  prepared.exit.whenExited(() => {
    fail(new ProcessError(ProcessErrno.IO, "idle exec Worker exited before successor launch"))
  })
  return {
    setOnFail(next: (error: unknown) => void): void {
      handler = next
    },
    stop(): void {
      active = false
    },
  }
}

export interface CreateInPlaceHandoffOptions {
  readonly sourcePid: number
  readonly sourceGeneration: number
  readonly rootPid: number
  readonly attachHeadroom: AttachHeadroom
  readonly canReuse: () => boolean
  readonly exposeOnEvict?: () => boolean
  readonly acquireTerminalBudget: () => () => void
  readonly onHeld: (handoff: InPlaceHandoff) => void
  readonly onReleased: (handoff: InPlaceHandoff) => void
  readonly onUnregisterPending: (handoff: InPlaceHandoff) => void
}

/** Creates the reservation-owned 4-state handoff slot (`EMPTY`/`HELD`/`CLAIMED`/`CLOSED`). */
export function createInPlaceHandoff(options: CreateInPlaceHandoffOptions): InPlaceHandoff {
  let state: InPlaceHandoffState = InPlaceHandoffState.EMPTY
  let held: HeldIdleWorker | undefined
  let idleFailure: unknown
  let exposedOut = false
  let stopped: Promise<void> | undefined
  let leaving: Promise<void> | undefined
  let releaseBudget: (() => void) | undefined

  const releaseTerminalBudget = (): void => {
    const release = releaseBudget
    releaseBudget = undefined
    release?.()
  }

  /** Returns the memory promised to the launch. */
  const releaseHolds = (): void => {
    releaseTerminalBudget()
    options.attachHeadroom.release()
  }

  const stopHeld = (idle: HeldIdleWorker, expose: boolean): void => {
    held = undefined
    state = InPlaceHandoffState.CLOSED
    options.onUnregisterPending(handoff)
    if (expose) exposeMainWorkerCharges(idle.workerRecord)
    idle.stopIdleWatch()
    const stop = idle.stopIdle()
    stopped = stop.stopped
    leaving = stop.exited
      .then(() => {
        leaving = undefined
      })
      .finally(() => options.onReleased(handoff))
    // A failed stop stays here for the launch to find.
    leaving.catch(() => {})
  }

  const handoff: InPlaceHandoff = {
    get state() {
      return state
    },
    sourcePid: options.sourcePid,
    sourceGeneration: options.sourceGeneration,
    rootPid: options.rootPid,
    canReuse(): boolean {
      return !exposedOut && options.canReuse()
    },
    holdTerminalBudget(): void {
      if (releaseBudget || state === InPlaceHandoffState.CLOSED) return
      releaseBudget = options.acquireTerminalBudget()
    },
    releaseTerminalBudget,
    acceptIdle(idle: HeldIdleWorker): boolean {
      if (state !== InPlaceHandoffState.EMPTY || !handoff.canReuse()) return false
      state = InPlaceHandoffState.HELD
      held = idle
      options.onHeld(handoff)
      return true
    },
    failIdle(error: unknown): void {
      if (state !== InPlaceHandoffState.HELD || !held) return
      idleFailure = error
      releaseHolds()
      stopHeld(held, false)
    },
    claimIdle():
      | { readonly prepared: PreparedWorker; readonly workerRecord: MainWorkerRecord }
      | undefined {
      if (idleFailure !== undefined) throw idleFailure
      if (exposedOut) return undefined
      if (!handoff.canReuse()) {
        void handoff.evictForExposure()
        return undefined
      }
      if (state !== InPlaceHandoffState.HELD || !held) {
        throw new ProcessError(ProcessErrno.IO, "in-place exec Worker is unavailable")
      }
      if (held.prepared.exit.settled) {
        handoff.failIdle(
          new ProcessError(ProcessErrno.IO, "in-place exec Worker exited before successor launch"),
        )
        throw idleFailure
      }
      state = InPlaceHandoffState.CLAIMED
      const idle = held
      held = undefined
      idle.stopIdleWatch()
      options.onUnregisterPending(handoff)
      options.onReleased(handoff)
      const interim = installInterimWorkerHandlers(idle.prepared.worker, idle.prepared.exit)
      return {
        prepared: { worker: idle.prepared.worker, exit: idle.prepared.exit, interim },
        workerRecord: idle.workerRecord,
      }
    },
    expose(): void {
      if (held) exposeMainWorkerCharges(held.workerRecord)
    },
    evictForExposure(): Promise<void> | undefined {
      exposedOut = true
      if (held) stopHeld(held, Boolean(options.exposeOnEvict?.()))
      return leaving
    },
    close(): Promise<void> {
      options.onUnregisterPending(handoff)
      releaseHolds()
      if (held) stopHeld(held, false)
      if (state === InPlaceHandoffState.EMPTY) state = InPlaceHandoffState.CLOSED
      return stopped ?? Promise.resolve()
    },
  }
  return handoff
}
