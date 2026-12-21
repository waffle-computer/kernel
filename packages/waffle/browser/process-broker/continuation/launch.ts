import { describeFailures } from "../../../core/control/error-causes.js"
import { walkArena, walkSparseArena, type ArenaWalk } from "../../../interrupt/arena-walk.js"
import {
  continuationImageOf,
  type CompanionModuleCache,
} from "../../../interrupt/companion-store.js"
import type { RewindMap } from "../../../interrupt/rewind-map.js"
import { WafflifyMemoryError } from "../../../interrupt/wafflify.js"
import { SharedMemoryAdmissionError } from "../../../memory/shared-memory-refusal.js"
import { isValidProgramBufferMeta } from "../../../memory/program-buffers.js"
import { RollbackError } from "../../rollback-error.js"
import { RestoreStep } from "../../../proc/owner/message-types.js"
const NO_FAILURE = 0
import { ParkLaneWord } from "../../../core/control/park-lane.js"
import { outOfMemory } from "../../../proc/start-failure.js"
import { claimOutcome } from "../../../proc/outcome.js"
import type { Reservation } from "../../../proc/owner/continuation/attempt.js"
import type {
  RestoreControlMessage,
  RestoreLaunchMessage,
  RestorePayload,
  RestoreRegistration,
} from "../../../proc/owner/service-messages.js"
import {
  ProcessExitKind,
  ProcessErrno,
  type ProcessContext,
  type ProcessHandle,
} from "../../../proc/types.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"
import type { DirectoryStampUnit } from "../../../proc/directory.js"
import type { NetworkEgress } from "../../net/outbound.js"
import {
  CapturedMemoryKind,
  type CapturedImage,
  type CapturedMemory,
  type RestoreSource,
  type RuntimeWorkerMessage,
} from "../../worker/contracts.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import type { WorkerLaunchOptions } from "../contracts.js"
import type { RuntimeChild } from "../image-records.js"
import type { ProcessImages } from "../process-images.js"
import type { SpawnReceipts } from "../spawn-receipts.js"
import type { WorkerImage } from "../worker-image.js"
import { watchFork, type ContinuationHooks, type ContinuationAttempt } from "./hooks.js"

type Events = Parameters<WorkerImage["publish"]>[3]
/** What the page knows about the image a child restores. */
type RestoreModuleFacts = Pick<RestoreSource, "activeData" | "companionModule" | "lazyOrdinals">
export interface RestoreLaunch {
  readonly shared?: RuntimeChild["sharedGuest"]
  readonly parent: RuntimeChild
  readonly transport: WorkerProcessTransport
  readonly registration: Omit<RestoreRegistration, "control">
  readonly egress: NetworkEgress | undefined
}

export interface RestoringWorker {
  readonly main: Pick<
    RuntimeChild,
    | "failed"
    | "threadPark"
    | "workerImage"
    | "attachments"
    | "ownerImage"
    | "physicalWorker"
    | "identity"
  >
  readonly control: SharedArrayBuffer
  construct(isAlive?: () => boolean): void | Promise<void>
  post(source: RestoreSource, events: Events): void
  abort(): Promise<void>
  adopt(
    context: ProcessContext,
    events: (message: Events["message"], error: Events["error"]) => void,
  ): ProcessHandle
}

interface LaunchHost {
  readonly images: Pick<ProcessImages, "restoreParent" | "prepareRestore" | "reserveRestore">
  readonly receipts: Pick<SpawnReceipts, "prepareRestore">
  readonly companions: CompanionModuleCache
  hooks?(): ContinuationHooks | undefined
  disposed?(): boolean
  canTakeMainSpare?(options: WorkerLaunchOptions): boolean
  hasReclaimableMainSpare?(): boolean
  evictAndSettleMainSpare?(): Promise<boolean>
  allocationCreated?(allocationId: string, physicalWorker: object, rootPid: number): void
  send(event: RestoreControlMessage): void
  report(error: unknown): void
}

function walkOrdinarySnapshot(snapshot: CapturedImage, map: RewindMap): ArenaWalk {
  const captured = snapshot.memory
  if (!captured) throw new Error("fork: missing ordinary snapshot memory")
  if (captured.kind === CapturedMemoryKind.SPARSE) {
    return walkSparseArena(captured, snapshot.arena, map)
  }
  if (captured.data.byteLength !== captured.totalBytes) {
    throw new Error("fork: ordinary snapshot memory length mismatch")
  }
  return walkArena(new Uint8Array(captured.data, 0, captured.totalBytes), snapshot.arena, map)
}

type Prepared = Awaited<ReturnType<SpawnReceipts["prepareRestore"]>>

function alreadyPublished(): never {
  throw new Error("fork: restored worker already published")
}

function snapshotTransferredBytes(memory: CapturedMemory): number {
  if (memory.kind === CapturedMemoryKind.SPARSE) {
    return memory.data.byteLength + memory.indices.byteLength
  }
  return memory.data.byteLength
}

class PendingRestore {
  private backing?: ReturnType<ProcessImages["reserveRestore"]>
  private parent?: RuntimeChild
  private prepared?: Prepared
  private preparing?: Promise<void>
  private acquiring?: Promise<void>
  private rollbackFailure?: RollbackError
  private firstFailure?: string
  private worker?: RestoringWorker
  private control?: Int32Array<SharedArrayBuffer>
  private snapshot?: CapturedImage
  private authorized = false
  private closed = false
  private readonly cancelPrepare = new AbortController()
  private releasing?: Promise<void>
  private readonly held: RuntimeWorkerMessage[] = []
  private events?: Events
  private readonly probe?: {
    readonly hooks: ContinuationHooks
    readonly abort: AbortController
    readonly attempt: ContinuationAttempt
  }

  constructor(
    readonly host: LaunchHost,
    readonly key: Reservation,
    readonly forget: () => void,
  ) {
    const hooks = host.hooks?.()
    if (!hooks) return
    const abort = new AbortController()
    const attempt: ContinuationAttempt = {
      ...key,
      signal: abort.signal,
      fail: (error) => this.fail(error),
      wakeParent: () => this.caller()?.threadPark?.wake(),
      expire: () => host.send({ kind: RestoreStep.EXPIRE, attempt: key }),
      forwardReady: () => this.forwardReady(),
      permit: () => {
        const lane = this.worker?.main.threadPark
        return lane && Atomics.load(new Int32Array(lane.sab), ParkLaneWord.PERMIT)
      },
      terminateParent: async () => {
        const parent = this.parent!
        await this.callerWorker().interrupt()
        parent.context.fail(new Error("fork: parent worker lost"))
      },
    }
    this.probe = { hooks, abort, attempt }
  }

  private forwardReady() {
    this.host.send({ kind: RestoreStep.READY, attempt: this.key })
  }

  private caller() {
    const entry = this.key.threaded?.entry
    return entry ? this.parent?.sharedGuest?.threads.get(entry.tid) : this.parent
  }

  private callerWorker() {
    const entry = this.key.threaded?.entry
    const parent = this.parent!
    return entry ? parent.sharedGuest!.threads.get(entry.tid)!.worker.image : parent.workerImage!
  }

  begin() {
    this.parent = this.host.images.restoreParent(this.key)
    if (this.key.threaded) {
      this.backing = this.host.images.reserveRestore(this.parent, this.key.pid)
    }
    if (this.probe) {
      watchFork(this.callerWorker(), this.probe.attempt)
      this.probe.hooks.begin?.(this.probe.attempt)
    }
    if (!this.closed && !this.firstFailure) {
      this.host.send({ kind: RestoreStep.ADMITTED, attempt: this.key })
    }
  }

  receive(event: RestoreLaunchMessage) {
    const { probe } = this
    switch (event.kind) {
      case RestoreStep.BEGIN:
        return this.begin()
      case RestoreStep.COPY:
        try {
          this.backing!.copy()
        } catch (error) {
          this.preparationFailed(error)
        } finally {
          this.host.send({ kind: RestoreStep.COPIED, attempt: this.key })
        }
        return
      case RestoreStep.PREPARE:
        this.preparing = this.prepare(event.payload)
        void this.preparing.catch((error: unknown) => this.preparationFailed(error))
        return
      case RestoreStep.RESTORE:
        this.authorized = true
        this.tryLaunch()
        return
      case RestoreStep.ACCEPTED:
        probe?.hooks.accepted?.(probe.attempt)
        return
      case RestoreStep.ADOPT:
        this.adopt(event.stamp)
        return
      case RestoreStep.ROLLBACK:
        return this.rollback(
          new Error(event.observedFailure ? (this.firstFailure ?? event.message) : event.message),
        )
    }
  }

  preparationFailed(error: unknown) {
    let errno: number = ProcessErrno.AGAIN
    try {
      if (error instanceof RollbackError) this.rollbackFailure = error
      if (
        error instanceof WafflifyMemoryError ||
        error instanceof SharedMemoryAdmissionError ||
        outOfMemory(error)
      )
        errno = ProcessErrno.NOMEM
    } catch {
      // An unreadable thrown value still requires a rollback.
    }
    this.fail(error, errno)
  }

  private async prepare(payload: RestorePayload) {
    const { probe } = this
    if (!this.parent) return
    this.prepared = await this.host.receipts.prepareRestore(payload)
    if (probe?.hooks.prepare && !this.closed) {
      const cancelled = new Promise<void>((resolve) =>
        probe.abort.signal.addEventListener("abort", () => resolve(), { once: true }),
      )
      await Promise.race([probe.hooks.prepare(probe.attempt), cancelled])
    }
    if (this.closed || this.firstFailure || this.host.disposed?.()) return
    const canTakeMainSpare =
      !this.key.threaded &&
      this.parent.continuation !== undefined &&
      this.host.canTakeMainSpare?.(this.parent.continuation) === true
    if (!canTakeMainSpare && this.host.hasReclaimableMainSpare?.()) {
      await this.host.evictAndSettleMainSpare?.()
    }
    if (this.closed || this.firstFailure || this.host.disposed?.()) return
    const exitParent = probe?.hooks.exitParent
    const worker = this.host.images.prepareRestore({
      parent: this.parent,
      shared: this.backing?.shared,
      ...this.prepared,
      registration: { attempt: this.key, exitParent },
    })
    this.worker = worker
    this.control = new Int32Array(worker.control)
    if (this.closed) {
      Atomics.compareExchange(this.control, 0, NO_FAILURE, ProcessErrno.AGAIN)
      return
    }
    this.tryLaunch()
  }

  async captured(snapshot: CapturedImage) {
    if (this.snapshot || this.closed) return
    const { probe } = this
    if (probe?.hooks.snapshot && snapshot.memory) {
      await probe.hooks.snapshot(probe.attempt, {
        ...snapshot,
        memory: snapshot.memory,
        bytes: snapshot.memory.totalBytes,
        transferredBytes: snapshotTransferredBytes(snapshot.memory),
      })
    }
    if (this.closed) return
    this.snapshot = snapshot
    this.tryLaunch()
  }

  private tryLaunch() {
    if (!this.worker || !this.authorized || !this.snapshot || this.closed || this.firstFailure) {
      return
    }
    const snapshot = this.snapshot
    this.snapshot = undefined
    this.authorized = false
    void this.launch(snapshot).catch((error) => this.fail(error))
  }

  private async launch(snapshot: CapturedImage) {
    const worker = this.worker!
    const { probe } = this
    const isAlive = () => !this.closed && !this.host.disposed?.()
    // A preparation allocation can fail with ENOMEM. Worker construction and posting
    // still roll back with EAGAIN, including host RangeErrors at either boundary.
    let companion: RestoreModuleFacts
    try {
      companion = await this.prepareRestoreCompanion(snapshot)
    } catch (error) {
      this.preparationFailed(error)
      return
    }
    if (!isAlive()) return
    if (probe?.hooks.construct) await probe.hooks.construct(probe.attempt)
    if (!isAlive()) return
    const acquiring = worker.construct(isAlive)
    if (acquiring) {
      this.acquiring = acquiring
      try {
        await acquiring
      } finally {
        if (this.acquiring === acquiring) this.acquiring = undefined
      }
    }
    if (!isAlive()) return
    if (probe) watchFork(worker.main.workerImage!, probe.attempt)
    if (probe?.hooks.post) await probe.hooks.post(probe.attempt)
    if (!isAlive()) return
    this.events = {
      message: (data) => this.receiveWorker(data),
      error: (event) => {
        event.preventDefault()
        this.fail(event.error ?? new Error(event.message))
      },
      publicationFailed: (error) => this.fail(error),
    }
    const shared = this.backing && { guard: this.backing.guard, entry: this.key.threaded!.entry }
    worker.post({ control: this.control!.buffer, snapshot, shared, ...companion }, this.events)
  }

  private async prepareRestoreCompanion(snapshot: CapturedImage): Promise<RestoreModuleFacts> {
    const module = this.parent!.context.module
    const record = continuationImageOf(module)
    if (!record) throw new Error("fork: missing continuation metadata")
    const walk = this.backing
      ? this.backing.inspectCopied((bytes) => walkArena(bytes, snapshot.arena, record.rewindMap))
      : walkOrdinarySnapshot(snapshot, record.rewindMap)
    const { activeData } = record
    if (walk.lazyOrdinals.length === 0) return { activeData }
    const companionModule = await this.host.companions.ensureWholeModule(module, {
      hook: this.probe?.hooks.companionSynthesize,
      signal: this.cancelPrepare.signal,
      deadlineMs: this.probe?.hooks.companionDeadlineMs,
    })
    return { activeData, companionModule, lazyOrdinals: walk.lazyOrdinals }
  }

  private receiveWorker(data: RuntimeWorkerMessage) {
    if (this.closed) return
    if (data.type === WorkerMessageType.RESTORE_READY) {
      if (data.id !== this.key.id) return
      const { probe } = this
      if (!probe?.hooks.ready) return this.forwardReady()
      const ready = probe.hooks.ready(probe.attempt)
      void Promise.resolve(ready).then(probe.attempt.forwardReady, (error) => this.fail(error))
      return
    }
    if (data.type === WorkerMessageType.RESTORE_FAILED) {
      if (data.id === this.key.id) this.fail(data.message, data.errno, data.marked)
      return
    }
    if (data.type === WorkerMessageType.SHARED_CONTROL_ALLOCATION) {
      this.worker!.main.workerImage!.controlAllocated(data.buffer, data.meta)
      if (isValidProgramBufferMeta(data.buffer, data.meta)) {
        this.host.allocationCreated?.(
          data.meta.allocationId,
          this.worker!.main.physicalWorker,
          this.worker!.main.identity.rootPid,
        )
      }
      return
    }
    this.held.push(data)
  }

  fail(error: unknown, errno: number = ProcessErrno.AGAIN, fromChild = false) {
    if (this.closed || this.firstFailure) return
    // Only the first writer owns the failure. The child posts after storing its own errno.
    if (
      this.control &&
      !fromChild &&
      Atomics.compareExchange(this.control, 0, NO_FAILURE, errno) !== NO_FAILURE
    )
      return
    const message = describeFailures([error])
    this.firstFailure = message
    this.worker?.main.threadPark?.wake()
    this.host.send({ kind: RestoreStep.FAILED, attempt: this.key, errno, message })
  }

  private adopt(stamp: DirectoryStampUnit) {
    const { host, parent, prepared, worker } = this
    const { module, adapter, execution } = parent!.context
    const adopted = prepared!.adopt(
      stamp,
      {
        executable: { kind: "module", module, adapter, execution, interruptible: true },
        adopt: (context) =>
          worker!.adopt(context, (message, error) => this.handoff(context, message, error)),
      },
      () => worker!.abort(),
    )
    this.forget()
    void adopted.then(
      () => this.settle(true),
      (error) => host.report(error),
    )
  }

  /** Install the normal handlers before the last sticky check. WorkerImage holds the
   * callbacks for the lifetime of the child, so none may keep the parent alive. */
  private handoff(context: ProcessContext, message: Events["message"], error: Events["error"]) {
    const events = this.events!
    this.probe?.hooks.adopt?.(this.probe.attempt)
    events.message = message
    events.error = error
    events.publicationFailed = alreadyPublished
    if (Atomics.load(this.control!, 0) !== NO_FAILURE) {
      claimOutcome(context.outcome, { kind: ProcessExitKind.EXITED, code: 126 })
      this.worker!.main.failed = true
    }
    for (const data of this.held) message(data)
    this.held.length = 0
  }

  rollback(reason: Error) {
    return (this.releasing ??= this.release(reason))
  }

  private async release(reason: Error) {
    if (this.closed) return
    this.closed = true
    this.cancelPrepare.abort()
    this.probe?.abort.abort()
    if (this.control) Atomics.compareExchange(this.control, 0, NO_FAILURE, ProcessErrno.AGAIN)
    this.worker?.main.threadPark?.wake()
    this.snapshot = undefined
    const { host, key } = this
    const failures: unknown[] = []
    const join = async (cleanup: () => Promise<void> | void) => {
      try {
        await cleanup()
      } catch (error) {
        failures.push(error)
      }
    }
    const { probe } = this
    if (probe?.hooks.rollback) await join(() => probe.hooks.rollback?.(probe.attempt, reason))
    await this.preparing?.catch(() => {})
    await this.acquiring?.catch(() => {})
    if (this.rollbackFailure) failures.push(this.rollbackFailure.cleanup)
    await join(() => this.worker?.abort())
    if (!this.worker && this.backing) await join(() => this.backing!.abandon())
    await join(() => this.prepared?.rollback())
    this.forget()
    if (failures.length)
      host.send({
        kind: RestoreStep.RELEASED,
        attempt: key,
        ok: false,
        error: describeFailures(failures),
      })
    else host.send({ kind: RestoreStep.RELEASED, attempt: key, ok: true })
    this.settle(false)
  }

  private settle(committed: boolean) {
    this.closed = true
    this.probe?.hooks.settled?.(this.probe.attempt, committed)
  }
}

export class RestoreLauncher {
  private disposed = false
  private readonly attempts = new Map<number, PendingRestore>()
  constructor(private readonly host: LaunchHost) {}

  async dispose() {
    this.disposed = true
    const reason = new Error("fork: process owner disposed")
    await Promise.all(Array.from(this.attempts.values(), (entry) => entry.rollback(reason)))
  }

  receive(event: RestoreLaunchMessage) {
    if (this.disposed) return
    const { attempt } = event
    const key = attempt.sourceImage
    if (event.kind === RestoreStep.BEGIN) {
      const entry = new PendingRestore(this.host, attempt, () => this.attempts.delete(key))
      this.attempts.set(key, entry)
      try {
        return entry.receive(event)
      } catch (error) {
        entry.preparationFailed(error)
      }
      return
    }
    const entry = this.attempts.get(key)
    if (!entry || entry.key.id !== attempt.id || entry.key.pid !== attempt.pid) return
    return entry.receive(event)
  }

  captured(key: number, snapshot: CapturedImage) {
    const entry = this.attempts.get(key)
    if (entry?.key.id === snapshot.id)
      void entry.captured(snapshot).catch((error) => entry.fail(error))
  }
}
