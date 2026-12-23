import type { ContextKey } from "../../../vfs/types.js"
import { EAGAIN, EINTR, EINVAL, EIO, ENOMEM, ENOSYS } from "../../../core/control/errno.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../../../core/control/park-lane.js"
import { NodeKinds } from "../../../core/node-kinds.js"
import {
  abortDirectoryFork,
  directoryHasProcessSibling,
  directoryState,
  isCollectedProcess,
  publishReservedDirectoryRow,
  RowPublishKind,
  type DirectoryStampUnit,
} from "../../directory.js"
import { epochAdmits } from "../../directory/arbiter.js"
import { cancelTimeout, scheduleTimeout } from "../../intrinsics.js"
import { outOfMemory } from "../../start-failure.js"
import {
  FIRST_IMAGE_GENERATION,
  checkedProcessCwd,
  JobLifetime,
  ProcessError,
  type SpawnRequest,
} from "../../types.js"
import { bodyNeedsAttachment, reserveForkChild } from "../fork.js"
import type { LaneKernel } from "../kernel-lane.js"
import { describeFailures } from "../../../core/control/error-causes.js"
import { RestoreStep } from "../message-types.js"
import type { MainRegistration, RestoreDiagnostic } from "../service-messages.js"
import { OWNER_MAX_REQUEST_ID, type OwnerRequestArea } from "../lane.js"
import type { OwnerRequestBody } from "../request-codec.js"
import { namedPipeIds, type NamedPipeFence } from "../pipes/fence.js"
import { ResourceKind } from "../resource-kind.js"
export { decodeThreadedReserve } from "./sources.js"
import {
  ContinuationKind,
  buildOwnerLaunchTransport,
  checkedRequest,
  checkLiveParent,
  checkSource,
  materializeStagedBindings,
  prepareSpawnResources,
  ContextRelease,
  releasePreparedResources,
  runStagePhase,
  resolveStagedCwd,
  type OwnerImage,
  type OwnerLaunchTransport,
  type OwnerRoot,
  type PreparedSpawn,
  type PreparedStage,
} from "../spawn.js"
import { isBootAdmissionOpen } from "../../directory/boot-state.js"
import type { ChangedLimits } from "../limits/store.js"
import { forkCallerInterrupted, captureForkSignalSnapshot } from "../signals.js"
import { isLogicalProcessStopped } from "../stop.js"
import { ThreadImagePhase, type ThreadImage } from "../threads.js"

export { RestoreTransport } from "./transport.js"

const RESTORE_DEADLINE_MS = 60_000

function armDeadline(expire: () => void): () => void {
  const handle = scheduleTimeout(expire, RESTORE_DEADLINE_MS)
  return () => cancelTimeout(handle)
}

export interface Reservation {
  readonly threaded?: {
    readonly task: number
    readonly entry?: { readonly tid: number; readonly startArg: number }
  }
  readonly parentPid: number
  readonly rootPid: number
  readonly root: number
  readonly sourceImage: number
  readonly generation: number
  readonly id: number
  readonly pid: number
  readonly contextKey: ContextKey
  readonly attachment: boolean
}

/** The page supplies only the fresh image channels. Identity and credentials stay with the owner. */
export interface RestoreImage extends OwnerRequestArea {
  readonly copyControl?: SharedArrayBuffer
  readonly key: number
  readonly parkLane: SharedArrayBuffer
  readonly kickPort?: MessagePort
  readonly vfsLaneId: number
}

interface RestoreTicket {
  readonly admitted: Promise<void>
  readonly shared?: {
    admitted: Promise<void>
    copy(): Promise<void>
  }
  prepare(
    transport: OwnerLaunchTransport,
    request: SpawnRequest,
    parent: OwnerImage,
  ): Promise<RestoreImage>
  /** Authorize construction. Only the restored leaf, never image registration, reports READY. */
  restore(ready: () => void, expire: () => void): void
  beforeObservation?(): void
  beforePublish?(): void
  /** Sticky host record, also sampled by the directory publisher on both sides of LIVE. */
  failed(): boolean
  failure?(): ProcessError | undefined
  /** Fence and join page attachments. The owner fences the allocated key, even before the stage reply. */
  rollback(reason: unknown): Promise<void>
  /** Take the stamp and publish the staged VFS record without launching another image. */
  adopt(stamp: DirectoryStampUnit): void
}

/** Private capability of the process owner's page connection. Absent on ordinary launches. */
export interface ContinuationPage {
  begin(reservation: Reservation, fail: (error: unknown) => void): RestoreTicket
  readonly armDeadline?: (expire: () => void) => () => void
}

interface ContinuationHost {
  readonly page: ContinuationPage
  readonly kernel: LaneKernel
  prepareMain(root: OwnerRoot, message: MainRegistration): () => void
  discard(key: number, id: number): void
  refuse(image: RestoreImage): void
  failedCleanup(parent: OwnerImage, event: RestoreDiagnostic): void
  fault(error: unknown): void
}

const Phase = Object.freeze({
  STAGING: "staging",
  CAPTURE: "capture",
  RESTORING: "restoring",
  READY: "ready",
  RELEASING: "releasing",
  RELEASED: "released",
  CLOSED: "closed",
} as const)
type Phase = (typeof Phase)[keyof typeof Phase]

function liveParent(parent: OwnerImage): boolean {
  if (parent.retired || !isBootAdmissionOpen(parent.root)) return false
  try {
    const row = directoryState(parent.handle)
    return epochAdmits(row.signals.arbiter, row.imageAdmission, parent.generation)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

function eligible(parent: OwnerImage, row: ReturnType<typeof directoryState>): boolean {
  if (!parent.park || parent.hostCommand || parent.continuation === ContinuationKind.PRE_EXEC)
    return false
  const threads = parent.root.threads
  const main = threads?.mainImage(row.pid)
  if (!threads || !main || main.key !== parent.holder || main.retired) return false
  if (main.epoch !== parent.generation || main.phase !== ThreadImagePhase.GRANTED) return false
  if (row.processKind !== "process" || row.processIdentity.pid !== row.pid) return false
  if (!epochAdmits(row.signals.arbiter, row.imageAdmission, parent.generation)) return false
  if (directoryHasProcessSibling(parent.handle, row.pid)) return false
  if (parent.continuation === ContinuationKind.THREADED) return true
  return main.key === parent.key && !threads.hasSiblings(parent.key)
}

function threadedCaller(parent: OwnerImage): Reservation["threaded"] {
  if (parent.continuation !== ContinuationKind.THREADED) return
  const threads = parent.root.threads!
  const caller = threads.image(parent.key)
  if (!caller?.copy) throw new ProcessError(EAGAIN, "fork: caller has no writer lane")
  const task = threads.publicTaskId(parent, caller.tid)
  if (parent.key === parent.holder) return { task }
  if (parent.startArg === undefined) throw new ProcessError(EAGAIN, "fork: missing thread entry")
  return { task, entry: { tid: caller.tid, startArg: parent.startArg } }
}

function admittedBody(body: OwnerRequestBody, job: number): OwnerRequestBody {
  const request = checkedRequest(body)
  if (!request.exactDescriptors || request.stageActions?.length || request.stagePreopens?.length)
    throw new ProcessError(ENOSYS, "fork needs the unchanged descriptor table")
  if (request.resources.some((resource) => resource.kind === ResourceKind.UNTRANSFERABLE))
    throw new ProcessError(ENOSYS, "fork cannot transfer this binding")
  // Inherit the job, credentials and group. No spawn attributes can change the restored process.
  return {
    executable: request.executable,
    argv: request.argv,
    env: request.env,
    cwd: checkedProcessCwd(request.cwd),
    job,
    fds: [],
    exactDescriptors: true,
    bindings: request.bindings,
    resources: request.resources,
    launchData: request.launchData,
  }
}

function refusal(error: unknown): number {
  try {
    if (outOfMemory(error) || (error instanceof ProcessError && error.errno === ENOMEM))
      return -ENOMEM
  } catch {
    // A foreign exception may reject even a prototype or property read.
  }
  return -EAGAIN
}

/**
 * What a fork the page refused fails with. EIO means that the page could not load its own code.
 * EAGAIN would say that a limit was reached, and shells answer it by waiting and forking again.
 */
function pageRefusal(error: unknown): number {
  return error instanceof ProcessError && error.errno === EIO ? -EIO : refusal(error)
}

interface PreparedRestore {
  readonly transport: OwnerLaunchTransport
  readonly publishedRequest: SpawnRequest
}

type Reply = number | undefined

/** A single owner turn makes each transition. Only the owner frame carries the parent's result. */
class Attempt {
  private phase: Phase = Phase.STAGING
  /** No request is outstanding between a successful reserve and the parent's finish. */
  private reply: ReturnType<typeof Promise.withResolvers<Reply>> | undefined =
    Promise.withResolvers<Reply>()
  private readonly closed = Promise.withResolvers<void>()
  private ticket?: RestoreTicket
  private attaching?: Promise<void>
  private registration?: RestoreImage
  private finished = false
  private ttyHolder?: number
  private cancelDeadline?: () => void
  private abandoned = false
  private result = -EAGAIN
  private readonly cancel = new AbortController()
  private sent = false
  private signals?: ReturnType<typeof captureForkSignalSnapshot>
  /** The parent's limits at the cut where the child's descriptor table was cloned. */
  private limits?: ChangedLimits
  private publishReply?: (pid: number) => void
  private staging?: Promise<void>
  private copying?: Promise<PreparedRestore>

  constructor(
    readonly parent: OwnerImage,
    readonly id: number,
    rootPid: number,
    threaded: Reservation["threaded"],
    private readonly child: DirectoryStampUnit,
    private readonly prepared: PreparedSpawn,
    private readonly host: ContinuationHost,
    private readonly remove: () => void,
  ) {
    this.reservation = {
      ...(threaded ? { threaded } : {}),
      parentPid: parent.handle.pid,
      rootPid,
      root: parent.root.key,
      sourceImage: parent.key,
      generation: parent.generation,
      id: this.id,
      pid: child.pid,
      contextKey: prepared.contextKey,
      attachment: prepared.needsAttachment,
    }
  }
  private readonly reservation: Reservation

  start(): Promise<Reply> {
    const { promise } = this.reply!
    void this.stage().catch((error: unknown) => this.abort(error))
    return promise
  }

  private async stage(): Promise<void> {
    const { parent, prepared, host } = this
    this.ticket = host.page.begin(this.reservation, (error) =>
      this.abort(error, pageRefusal(error)),
    )
    if (this.phase !== Phase.STAGING) return
    if (this.reservation.threaded) {
      if (!this.ticket.shared) throw new Error("fork: missing shared admission")
      await this.ticket.shared.admitted
      if (this.phase !== Phase.STAGING) return
      if (!liveParent(parent)) return void this.retire()
      this.phase = Phase.CAPTURE
      this.reply!.resolve(0)
      this.reply = undefined
      return
    }
    const stage: PreparedStage = {}
    const staging = runStagePhase(parent, prepared, undefined, true, host, stage, {
      dropCloexec: false,
    })
    this.staging = staging
    const clearStaging = () => {
      if (this.staging === staging) this.staging = undefined
    }
    void staging.then(clearStaging, clearStaging)
    await Promise.all([staging, this.ticket.admitted])
    if (this.phase !== Phase.STAGING) return
    if (!liveParent(parent)) return void this.retire()
    this.limits = parent.root.limits.snapshot(parent.handle.pid)
    const launch = this.materialize(stage)
    this.phase = Phase.CAPTURE
    this.startPrivateAttach(launch)
    if (this.phase !== Phase.CAPTURE) return
    this.reply!.resolve(0)
    this.reply = undefined
  }

  /** A cloned slot can still name a parent-owned pipe or TTY. Retain its child
   * reference before another writer can close the last parent reference. */
  private materialize(stage: PreparedStage): PreparedRestore {
    const { parent, prepared, child } = this
    const { bindings, resources } = materializeStagedBindings(parent, prepared, stage)
    const { effectiveCwd, publishedRequest } = resolveStagedCwd(prepared, stage.staged, true)
    const transport = buildOwnerLaunchTransport(
      parent,
      { kind: NodeKinds.DIRECTORY, ...child },
      prepared,
      effectiveCwd,
      bindings,
      resources,
    )
    return { transport, publishedRequest }
  }

  private startPrivateAttach({ transport, publishedRequest }: PreparedRestore): void {
    let pending: Promise<RestoreImage>
    try {
      pending = this.ticket!.prepare(transport, publishedRequest, this.parent)
    } catch (error) {
      this.abort(error)
      return
    }
    this.sent = true
    const attaching = this.completePrivateAttach(pending)
      .catch((error: unknown) => this.abort(error))
      .finally(() => {
        if (this.attaching === attaching) this.attaching = undefined
      })
    this.attaching = attaching
  }

  private async completePrivateAttach(pending: Promise<RestoreImage>): Promise<void> {
    const registration = await pending
    if (this.phase !== Phase.CAPTURE) return this.host.refuse(registration)
    this.registration = registration
    if (!liveParent(this.parent)) return void this.retire()
    if (this.ticket!.failed()) {
      throw this.ticket!.failure?.() ?? new Error("fork: child preparation failed")
    }
    this.tryRestorePrivate()
  }

  private tryRestorePrivate(): void {
    if (this.phase !== Phase.CAPTURE || !this.registration || !this.finished) return
    if (!liveParent(this.parent)) return void this.retire()
    if (this.ticket!.failed()) {
      return this.abort(this.ticket!.failure?.() ?? new Error("fork: child restore failed"))
    }
    this.restore()
  }

  private async attach(
    { transport, publishedRequest }: PreparedRestore,
    phase: Phase,
  ): Promise<void> {
    const { parent, host } = this
    const pending = this.ticket!.prepare(transport, publishedRequest, parent)
    this.sent = true
    const attaching = (async () => {
      const registration = await pending
      if (this.phase !== phase) return host.refuse(registration)
      this.registration = registration
      if (!liveParent(parent)) return void this.retire()
      if (this.ticket!.failed()) {
        throw this.ticket!.failure?.() ?? new Error("fork: child preparation failed")
      }
    })()
    this.attaching = attaching
    try {
      await attaching
    } finally {
      if (this.attaching === attaching) this.attaching = undefined
    }
  }

  private async copy(signal: AbortSignal): Promise<PreparedRestore> {
    const stage: PreparedStage = {}
    await runStagePhase(this.parent, this.prepared, undefined, true, this.host, stage, {
      forkSnapshot: true,
      forkSignal: signal,
    })
    signal.throwIfAborted()
    const launch = this.materialize(stage)
    this.signals = captureForkSignalSnapshot(this.parent)
    this.limits = this.parent.root.limits.snapshot(this.parent.handle.pid)
    await this.ticket!.shared!.copy()
    return launch
  }

  private async seal(expire: () => void): Promise<void> {
    this.copying = this.parent.root.threads!.withCopyFence(
      this.parent,
      this.id,
      this.cancel.signal,
      (signal) => this.copy(signal),
    )
    const launch = await this.copying
    if (this.phase !== Phase.RESTORING) return
    if (!liveParent(this.parent)) return void this.retire()
    await this.attach(launch, Phase.RESTORING)
    if (this.phase === Phase.RESTORING) this.ticket!.restore(() => this.ready(), expire)
  }

  finish(errno: number, publishReply: (pid: number) => void): Reply | Promise<Reply> {
    if (this.reply || this.finished) return -EAGAIN
    this.publishReply = publishReply
    this.reply = Promise.withResolvers<Reply>()
    this.finished = true
    if (this.phase === Phase.CAPTURE) {
      if (errno) this.abort(new ProcessError(errno, "fork: snapshot transfer failed"))
      else if (this.reservation.threaded) this.restore()
      else this.tryRestorePrivate()
    }
    this.reconcile()
    return this.reply.promise
  }

  private restore(): void {
    this.phase = Phase.RESTORING
    try {
      const schedule = this.host.page.armDeadline ?? armDeadline
      const expire = () => {
        if (this.phase === Phase.RESTORING) this.abort(new Error("fork: restore deadline expired"))
      }
      this.cancelDeadline = schedule(expire)
      if (this.reservation.threaded) void this.seal(expire).catch((error) => this.abort(error))
      else this.ticket!.restore(() => this.ready(), expire)
    } catch (error) {
      this.abort(error)
    }
  }

  private ready(): void {
    if (this.phase !== Phase.RESTORING) return
    this.phase = Phase.READY
    this.disarm()
    this.reconcile()
  }

  private disarm(): void {
    this.cancelDeadline?.()
    this.cancelDeadline = undefined
  }

  reconcile(): void {
    if (this.phase === Phase.CLOSED || this.phase === Phase.RELEASING) return
    if (this.abandoned || !liveParent(this.parent)) return void this.retire()
    if (this.phase !== Phase.RELEASED && this.ticket?.failed())
      return this.abort(this.ticket.failure?.() ?? new Error("fork: child restore failed"))
    if (isLogicalProcessStopped(this.parent.root, this.parent.handle.pid)) return
    if (this.phase === Phase.READY) this.commit()
    if (this.phase === Phase.RELEASED && this.reply) this.close(this.result)
  }

  private prepareRegistration(registration: RestoreImage): () => void {
    const { parent, child, prepared } = this
    const { parkLane } = registration
    if (
      Boolean(this.reservation.threaded) !== Boolean(registration.copyControl) ||
      parkLane.byteLength < PARK_LANE_BYTES ||
      Atomics.load(new Int32Array(parkLane), ParkLaneWord.PERMIT) !== PermitState.PENDING
    )
      throw new Error("fork: invalid restore permit")
    const install = this.host.prepareMain(parent.root, {
      ...registration,
      ...child,
      continuation: true,
      root: parent.root.key,
      generation: FIRST_IMAGE_GENERATION,
      contextKey: prepared.contextKey,
      caller: { ...parent.caller, contextKey: prepared.contextKey },
      cgroup: parent.cgroup,
      hostPrograms: parent.hostPrograms,
      commandTransfer: parent.commandTransfer,
    })
    this.ttyHolder = registration.key
    for (const id of prepared.ttyTransfers) parent.root.ttys.adoptTransfer(registration.key, id)
    return install
  }

  private commit(): void {
    const { parent, child, prepared, host } = this
    const ticket = this.ticket!
    let install: () => void
    try {
      const row = checkSource(parent)
      if (
        !eligible(parent, row) ||
        threadedCaller(parent)?.task !== this.reservation.threaded?.task
      )
        throw new Error("fork: parent no longer eligible")
      install = this.prepareRegistration(this.registration!)
      publishReservedDirectoryRow(
        parent.handle,
        child.slot,
        child.pid,
        {
          kind: RowPublishKind.RESTORE,
          signals: this.signals,
          failed: () => ticket.failed(),
          beforeObservation: ticket.beforeObservation,
        },
        {
          beforePublish: ticket.beforePublish,
          contextKey: prepared.contextKey,
          checkParent: (current) => checkLiveParent(parent, current, false),
        },
      )
    } catch (error) {
      return this.abort(ticket.failure?.() ?? error)
    }
    // LIVE is irreversible. End the attempt before registration can grant the permit.
    this.close(undefined)
    try {
      this.publishReply!(child.pid)
      parent.root.limits.adopt(child.pid, this.limits)
      parent.root.ttys.onSpawnProcess(parent.handle.pid, child.pid, false)
      install()
      ticket.adopt(child)
    } catch (error) {
      host.fault(error)
    }
  }

  retire(): Promise<void> {
    this.abandoned = true
    if (this.phase === Phase.RELEASED) this.close(undefined)
    else this.abort(new Error("fork: parent retired"))
    return this.closed.promise
  }

  retiresChild(key: number): boolean {
    return this.registration?.key === key
  }

  abort(reason: unknown, result = refusal(reason)): void {
    if (
      this.phase === Phase.CLOSED ||
      this.phase === Phase.RELEASING ||
      this.phase === Phase.RELEASED
    )
      return
    this.phase = Phase.RELEASING
    this.cancel.abort(reason)
    this.disarm()
    if (this.registration) this.host.refuse(this.registration)
    this.result = result
    void this.rollback(reason).catch((error: unknown) => this.host.fault(error))
  }

  private async rollback(reason: unknown): Promise<void> {
    const errors: unknown[] = []
    // A synchronous refusal from begin may still be returning the ticket to cancel.
    if (!this.ticket) await Promise.resolve()
    if (!this.sent) this.host.discard(this.parent.key, this.id)
    // A failed page fence is debt too. Still join the kernel turn, including an in-flight clone.
    try {
      await this.ticket?.rollback(reason)
    } catch (error) {
      errors.push(error)
    }
    // The page fence must unblock prepare. Wait for any in-flight kernel staging before fencing
    // the context so a late stageContext cannot leave a staged context or pipe hold behind.
    if (this.staging) await Promise.allSettled([this.staging])
    this.staging = undefined
    if (this.copying) await Promise.allSettled([this.copying])
    if (this.attaching) await Promise.allSettled([this.attaching])
    this.attaching = undefined
    try {
      if (this.ttyHolder !== undefined) this.parent.root.ttys.retireImage(this.ttyHolder)
    } catch (error) {
      errors.push(error)
    }
    const released = await releasePreparedResources(this.prepared, true, ContextRelease.FENCE, {
      kernel: this.host.kernel,
      report: (error) => errors.push(error),
    })
    if (released && !errors.length && !abortDirectoryFork(this.child))
      errors.push(new Error("fork: reserved child identity lost during rollback"))
    if (!released || errors.length) {
      this.close(undefined)
      return this.host.failedCleanup(this.parent, {
        kind: RestoreStep.CLEANUP_FAILED,
        attempt: this.reservation,
        message: "fork: abort cleanup failed",
        primary: describeFailures([reason]),
        cleanup: describeFailures(errors),
      })
    }
    this.registration = undefined
    this.ticket = undefined
    this.phase = Phase.RELEASED
    this.reconcile()
  }

  private close(result: Reply): void {
    this.phase = Phase.CLOSED
    this.remove()
    this.reply?.resolve(result)
    this.closed.resolve()
  }
}

export class OwnerContinuations {
  // The main membership is unique to this root, process incarnation and epoch.
  private readonly attempts = new Map<ThreadImage, Attempt>()

  constructor(private readonly host: ContinuationHost) {}

  pending(parent: OwnerImage): boolean {
    const main = parent.root.threads?.mainImage(parent.handle.pid)
    return main !== undefined && this.attempts.has(main)
  }

  async admitReserve(
    image: OwnerImage,
    id: number,
    body: OwnerRequestBody,
    claimed: () => void,
    fence: NamedPipeFence,
    isActive: () => boolean,
    isKernelStopped: () => boolean,
  ): Promise<Reply | undefined> {
    if (!isActive()) return
    if (this.pending(image)) return -EAGAIN
    if (bodyNeedsAttachment(body) && image.lane.attached() !== id) return -EINVAL
    const names = namedPipeIds(body)
    if (names.length) await fence.wait(image, image.lane, names)
    if (!isActive()) return
    if (!isBootAdmissionOpen(image.root) || isKernelStopped()) return -EAGAIN
    const { root } = image
    root.jobControl.onResume ??= (pid) => this.reconcile(root, pid)
    return this.reserve(image, id, body, claimed)
  }

  reserve(
    parent: OwnerImage,
    id: number,
    body: OwnerRequestBody,
    claimed: () => void,
  ): Reply | Promise<Reply> {
    if (
      id >= OWNER_MAX_REQUEST_ID ||
      parent.forkReservation ||
      parent.activeChildContext ||
      this.pending(parent)
    )
      return -EAGAIN
    const row = checkSource(parent)
    if (!eligible(parent, row)) return -ENOSYS
    const main = parent.root.threads!.mainImage(row.pid)!
    const threaded = threadedCaller(parent)
    if (forkCallerInterrupted(parent, row, Boolean(threaded))) return threaded ? -EAGAIN : -EINTR
    const request = admittedBody(body, row.job)
    let child: DirectoryStampUnit | undefined
    try {
      child = reserveForkChild(parent.root)
      const prepared = prepareSpawnResources(
        parent,
        child.pid,
        row.job,
        JobLifetime.INDEPENDENT,
        "process",
        request.cwd,
        parent.cgroup,
        request,
        { deferValidation: Boolean(threaded) },
      )
      const attempt = new Attempt(
        parent,
        id,
        row.rootPid,
        threaded,
        child,
        prepared,
        this.host,
        () => this.attempts.delete(main),
      )
      this.attempts.set(main, attempt)
      claimed()
      return attempt.start()
    } catch (error) {
      if (child) abortDirectoryFork(child)
      return refusal(error)
    }
  }

  finish(
    parent: OwnerImage,
    id: number,
    errno: number,
    publishReply: (pid: number) => void,
  ): Reply | Promise<Reply> {
    const main = parent.root.threads?.mainImage(parent.handle.pid)
    const attempt = main && this.attempts.get(main)
    if (attempt?.id !== id || attempt.parent !== parent) return -EAGAIN
    return attempt.finish(errno, publishReply)
  }

  reconcile(root: OwnerRoot, pid?: number): void {
    for (const attempt of this.attempts.values()) {
      const { parent } = attempt
      if (parent.root === root && (pid === undefined || parent.handle.pid === pid))
        attempt.reconcile()
    }
  }

  retire(key: number): Promise<void> | undefined {
    for (const attempt of this.attempts.values()) {
      const { parent } = attempt
      if (parent.key === key || parent.holder === key) return attempt.retire()
      if (attempt.retiresChild(key)) attempt.abort(new Error("fork: restore image retired"))
    }
    return undefined
  }

  kernelLost(): void {
    for (const attempt of this.attempts.values())
      attempt.abort(new Error("fork: filesystem owner lost"))
  }

  dispose(root?: OwnerRoot): void {
    for (const attempt of this.attempts.values())
      if (!root || attempt.parent.root === root) void attempt.retire()
  }
}
