import { describeFailures } from "../../../core/control/error-causes.js"
import { SharedMemoryAdmissionError } from "../../../memory/shared-memory-refusal.js"
import { RollbackError } from "../../rollback-error.js"
import { RestoreStep } from "../../../proc/owner/message-types.js"
const NO_FAILURE = 0
import { ParkLaneWord } from "../../../core/control/park-lane.js"
import { bytes, type RuntimeReservations } from "../../../memory/reservations.js"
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
import type { CapturedImage, RestoreSource, RuntimeWorkerMessage } from "../../worker/contracts.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import type { RuntimeChild } from "../image-records.js"
import type { ProcessImages } from "../process-images.js"
import type { SpawnReceipts } from "../spawn-receipts.js"
import type { WorkerImage } from "../worker-image.js"
import { watchFork, type ContinuationHooks, type ContinuationAttempt } from "./hooks.js"

type Events = Parameters<WorkerImage["publish"]>[3]
export interface RestoreLaunch {
  readonly parent: RuntimeChild
  readonly transport: WorkerProcessTransport
  readonly registration: RestoreRegistration
  readonly egress: NetworkEgress | undefined
}

export interface RestoringWorker {
  readonly main: Pick<
    RuntimeChild,
    "failed" | "threadPark" | "workerImage" | "attachments" | "ownerImage"
  >
  construct(): void
  post(source: RestoreSource, events: Events): void
  abort(): Promise<void>
  adopt(
    context: ProcessContext,
    events: (message: Events["message"], error: Events["error"]) => void,
  ): ProcessHandle
}

interface LaunchHost {
  readonly images: Pick<ProcessImages, "restoreParent" | "prepareRestore">
  readonly receipts: Pick<SpawnReceipts, "prepareRestore">
  readonly reservations: RuntimeReservations
  readonly hooks?: ContinuationHooks
  send(event: RestoreControlMessage): void
  report(error: unknown): void
}

type Prepared = Awaited<ReturnType<SpawnReceipts["prepareRestore"]>>

function alreadyPublished(): never {
  throw new Error("fork: restored worker already published")
}

class PendingRestore {
  readonly abort = new AbortController()
  private parent?: RuntimeChild
  private prepared?: Prepared
  private preparing?: Promise<void>
  private rollbackFailure?: RollbackError
  private firstFailure?: string
  private worker?: RestoringWorker
  private control?: Int32Array<SharedArrayBuffer>
  private snapshot?: CapturedImage
  private authorized = false
  private closed = false
  private releasing?: Promise<void>
  private readonly held: RuntimeWorkerMessage[] = []
  private events?: Events
  readonly attempt: ContinuationAttempt

  constructor(
    readonly host: LaunchHost,
    readonly key: Reservation,
    readonly forget: () => void,
  ) {
    this.attempt = {
      ...key,
      signal: this.abort.signal,
      fail: (error) => this.fail(error),
      wakeParent: () => this.parent?.threadPark?.wake(),
      expire: () => host.send({ kind: RestoreStep.EXPIRE, attempt: key }),
      forwardReady: () => host.send({ kind: RestoreStep.READY, attempt: key }),
      permit: () => {
        const lane = this.worker?.main.threadPark
        return lane && Atomics.load(new Int32Array(lane.sab), ParkLaneWord.PERMIT)
      },
      terminateParent: async () => {
        const parent = this.parent!
        await parent.workerImage!.interrupt()
        parent.context.fail(new Error("fork: parent worker lost"))
      },
    }
  }

  begin() {
    const { parentPid, sourceImage, generation } = this.key
    this.parent = this.host.images.restoreParent(parentPid, sourceImage, generation)
    if (this.host.hooks) watchFork(this.parent.workerImage!, this.attempt)
    this.host.hooks?.begin?.(this.attempt)
  }

  receive(event: RestoreLaunchMessage) {
    const { hooks } = this.host
    switch (event.kind) {
      case RestoreStep.BEGIN:
        return this.begin()
      case RestoreStep.PREPARE:
        this.preparing = this.prepare(event.payload)
        void this.preparing.catch((error: unknown) => this.preparationFailed(error))
        return
      case RestoreStep.RESTORE:
        this.authorized = true
        this.tryLaunch()
        return
      case RestoreStep.ACCEPTED:
        hooks?.accepted?.(this.attempt)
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

  private preparationFailed(error: unknown) {
    let errno: number = ProcessErrno.AGAIN
    try {
      if (error instanceof RollbackError) this.rollbackFailure = error
      if (error instanceof SharedMemoryAdmissionError) errno = ProcessErrno.NOMEM
    } catch {
      // An unreadable thrown value still requires a rollback.
    }
    this.fail(error, errno)
  }

  private async prepare(payload: RestorePayload) {
    if (this.host.hooks?.prepare) {
      const cancelled = new Promise<void>((resolve) =>
        this.abort.signal.addEventListener("abort", () => resolve(), { once: true }),
      )
      await Promise.race([this.host.hooks.prepare(this.attempt), cancelled])
    }
    if (this.closed || !this.parent) return
    this.prepared = await this.host.receipts.prepareRestore(payload)
    if (this.closed) return
    const control = this.host.reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(Int32Array.BYTES_PER_ELEMENT),
    })
    try {
      const view = new Int32Array(control)
      const { exitParent } = this.host.hooks ?? {}
      this.worker = this.host.images.prepareRestore({
        parent: this.parent,
        ...this.prepared,
        registration: { attempt: this.key, control, exitParent },
      })
      this.control = view
    } catch (error) {
      // Admission can fail before the park takes ownership. Its own abort may already have refunded it.
      this.host.reservations.release("control", control)
      throw error
    }
  }

  async captured(snapshot: CapturedImage) {
    if (this.snapshot || this.closed) return
    await this.host.hooks?.snapshot?.(this.attempt, {
      ...snapshot,
      bytes: snapshot.memory.byteLength,
    })
    if (this.closed) return
    this.snapshot = snapshot
    this.tryLaunch()
  }

  private tryLaunch() {
    if (!this.authorized || !this.snapshot || this.closed) return
    const snapshot = this.snapshot
    this.snapshot = undefined
    this.authorized = false
    void this.launch(snapshot).catch((error) => this.fail(error))
  }

  private async launch(snapshot: CapturedImage) {
    const worker = this.worker!
    await this.host.hooks?.construct?.(this.attempt)
    if (this.closed) return
    worker.construct()
    if (this.host.hooks) watchFork(worker.main.workerImage!, this.attempt)
    await this.host.hooks?.post?.(this.attempt)
    if (this.closed) return
    this.events = {
      message: (data) => this.receiveWorker(data),
      error: (event) => {
        event.preventDefault()
        this.fail(event.error ?? new Error(event.message))
      },
      publicationFailed: (error) => this.fail(error),
    }
    worker.post({ control: this.control!.buffer, snapshot }, this.events)
  }

  private receiveWorker(data: RuntimeWorkerMessage) {
    if (this.closed) return
    if (data.type === WorkerMessageType.RESTORE_READY) {
      if (data.id !== this.key.id) return
      const ready = this.host.hooks?.ready?.(this.attempt)
      void Promise.resolve(ready).then(this.attempt.forwardReady, (error) => this.fail(error))
      return
    }
    if (data.type === WorkerMessageType.RESTORE_FAILED) {
      if (data.id === this.key.id) this.fail(data.message, data.errno, true)
      return
    }
    if (data.type === WorkerMessageType.SHARED_CONTROL_ALLOCATION)
      return this.worker!.main.workerImage!.controlAllocated(data.buffer)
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
    this.host.hooks?.adopt?.(this.attempt)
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
    this.abort.abort()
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
    await join(() => host.hooks?.rollback?.(this.attempt, reason))
    await this.preparing?.catch(() => {})
    if (this.rollbackFailure) failures.push(this.rollbackFailure.cleanup)
    await join(() => this.worker?.abort())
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
    this.host.hooks?.settled?.(this.attempt, committed)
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
        entry.fail(error)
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
