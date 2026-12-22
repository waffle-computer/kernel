import { closeStopAdmission } from "../../../core/control/bootstrap-claim.ts"
import {
  continuationImageOf,
  type CompanionModuleCache,
} from "../../../interrupt/companion-store.js"
import { CompanionTransferResponder } from "../continuation/companion-transfer.js"
import { probeFork } from "../continuation/hooks.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import { MAX_PROCESS_THREADS } from "../../../core/control/thread-limits.js"
import { readOutcome, serializeOutcome } from "../../../proc/outcome.js"
import { sharedArrayBufferMaxByteLength } from "../../../proc/intrinsics/host.js"
import { GroupPlan, type RuntimeReservations } from "../../../memory/reservations.js"
import { isValidProgramBufferMeta } from "../../../memory/program-buffers.js"
import type { ThreadLaunchPayload } from "../../../proc/owner/thread-spawns.ts"
import type { GuestOperationBinding } from "../../operations/protocol.js"
import type { WorkerProcessMessage } from "../../../proc/worker-client.js"
import { WORKER_PROCESS_MESSAGE } from "../../../proc/owner/worker-transport.js"
import type { WorkerPipeBroker } from "../../../proc/worker-pipes.js"
import type { RuntimeHostIdentity } from "../../process-context.js"
import { processStartRecord } from "../../process-start.js"
import type { RuntimeWorkerMessage, RuntimeWorkerRequest } from "../../worker/contracts.js"
import { OutputStream, WorkerMessageType } from "../../worker/message-types.js"
import { WorkerLifetimeType } from "../../../core/worker-exit-lock.js"
import { confirmClaimantCrash } from "../retirement/image-completion.js"
import { claimBootstrapCapabilities } from "../bootstrap-claims.js"
import type { ProcessFilesystem } from "../contracts.js"
import type { ProcessOwnerChannel } from "../process-owner.js"
import type {
  ImageHost,
  RuntimeChild,
  SharedGuestImages,
  ThreadImageRecord,
} from "../image-records.js"
import type { ProcessEgress } from "../network-egress.js"
import type { LaneProcess, SocketLaneManager } from "../socket-lanes.js"
import type { GraphicsConnection, GraphicsGrant } from "../../display/protocol.js"
import type { TerminalOutputReader } from "../../terminal-output.js"
import { inheritedAllocationIds, type PipeReturns } from "../pipes/returns.js"
import type { TerminalOutputs } from "../terminal-outputs.js"
import {
  AttachmentName,
  filesystemAttachment,
  ownerAttachment,
  parkAttachment,
  socketAttachment,
  waitAttachment,
  type AttachedThread,
  type PostedAttachments,
  type ThreadAttachmentProvider,
} from "./attachments.js"
import {
  allocateThreadImageBuffers,
  registerOwnerWithThreadPark,
  type ThreadParkManager,
} from "./park.js"
import { lostImageReleases, settleExecLane } from "./main-revocation.js"
import { WorkerImage, isPreparedWorker, type PreparedWorker } from "../worker-image.js"
import type { ReadyWorkerPool } from "../worker-pool.js"
import { isWorkerQuotaError, unarmedPreparedWorker } from "../workers/spare-worker.js"
import { createModuleWorker, type WorkerSource } from "../../worker/source.js"
import { preview1Launch } from "../../../programs/preview1.js"
import { ProcessThreadImages, type BuiltThreadImage, type IdleThreadWorkers } from "./images.js"
import { noRoom } from "./memory-room.js"
import { takeWorker, threadBytes } from "./reuse.js"
import { ThreadWorkerState, type ThreadWorkerRecord } from "./worker-record.js"
import { abortThreadImage, stopThreadWorker, threadReturned, workerFailed } from "./stop.js"
import { hasHardware } from "./hardware-attachment.js"
import { ThreadWorkerPool } from "./worker-pool.js"
export { stopExecSiblings, stopThreadImages } from "./stop.js"

// The page's thread component: it builds each secondary thread image of a threaded process
// through the same image steps as the process's main image (the shared alias guest plan, the
// epoch's attachments and the one Worker entry), and stops it on its own return or with its
// process. Loaded on the first `thread-spawn`.

/** What the thread component borrows from `ProcessImages` and its broker. */
export interface ThreadLaunchHost {
  readonly reservations: RuntimeReservations
  readonly companions: CompanionModuleCache
  readonly threadParks: ThreadParkManager
  readonly socketLanes: SocketLaneManager
  /** The page-owned outbound records: each image runs with its process's. */
  readonly egress: Pick<ProcessEgress, "acceptImage">
  /** What each of a process's socket lanes serves: its outbound record and its image. */
  laneProcess(pid: number, generation: number, graphics: GraphicsGrant | undefined): LaneProcess
  readonly filesystem: ProcessFilesystem
  readonly workers: ReadyWorkerPool
  readonly pipes: WorkerPipeBroker
  /** Counts the Workers that may still run a transfer on a closed pipe. */
  readonly pipeReturns: PipeReturns
  readonly terminalOutputs: TerminalOutputs
  readonly hostIdentity: RuntimeHostIdentity | null
  /** The boot epoch every thread Worker installs before guest code runs. */
  readonly bootEpochNs: bigint
  readonly images: ImageHost
  registerPark(pid: number, park: Int32Array): () => void
  /** The live main image of process `pid` the owner registered as `key`. */
  mainImage(pid: number, key: number): RuntimeChild | undefined
  /** The thread image `tid`'s operation diagnostics binding, when its process records one. */
  enrollOperations(main: RuntimeChild, tid: number): GuestOperationBinding | undefined
  /** A runtime-proc message one of `main`'s thread images sent for its process. */
  processMessage(main: RuntimeChild, record: ThreadImageRecord, data: WorkerProcessMessage): void
  /** A thread image reported its process's exit or failure (`EXIT`, `ERROR`, `CLEANUP_ERROR`). */
  processEnded(main: RuntimeChild, data: ThreadProcessEnd): void
  /** The Worker of thread `record` failed while it could run guest code. */
  processFailed(main: RuntimeChild, record: ThreadImageRecord, error: unknown): void
}

/** The messages by which a thread image reports that its process ended. */
export type ThreadProcessEnd = Extract<
  RuntimeWorkerMessage,
  {
    type:
      | typeof WorkerMessageType.EXIT
      | typeof WorkerMessageType.ERROR
      | typeof WorkerMessageType.CLEANUP_ERROR
  }
>

/** The runtime's thread component; `launch` answers every `THREAD_LAUNCH` of every process. */
export function createThreadImages(host: ThreadLaunchHost): ProcessThreadImages {
  const idle: IdleThreadWorkers = {
    serves: ({ pid, mainImage }) => {
      const shared = host.mainImage(pid, mainImage)?.sharedGuest
      return shared !== undefined && (host.workers.threads?.idleOf(shared) ?? 0) > 0
    },
    evict: () => host.workers.threads?.evict() ?? false,
  }
  const images: ProcessThreadImages = new ProcessThreadImages(
    { build: (payload, onAbort) => buildThreadImage(host, payload, images, onAbort), idle },
    {
      threadReady: (key) => host.images.threadReady(key),
      threadFailed: (ticket) => host.images.threadFailed(ticket),
      report: (error) => host.images.report(error),
    },
  )
  return images
}

const MAX_THREAD_QUOTA_RETRIES = 3

function threadEpochOpen(
  host: ThreadLaunchHost,
  payload: ThreadLaunchPayload,
  main: RuntimeChild,
  shared: SharedGuestImages,
): boolean {
  return (
    host.mainImage(payload.pid, payload.mainImage) === main &&
    !main.stopping &&
    !shared.sealed &&
    main.attachments !== undefined &&
    !main.attachments.retired &&
    !host.workers.isDisposed
  )
}

function abortUnattachedAdmission(admitted: AdmittedThread): void {
  admitted.threadPark.abortUnposted()
  admitted.worker.ticket.abort()
  admitted.worker.alias.abortBeforeTransfer()
}

function stopUnclaimedThreadWorker(
  host: ThreadLaunchHost,
  pool: ThreadWorkerPool | undefined,
  acquired: PreparedWorker | Worker,
): void {
  if (isPreparedWorker(acquired)) {
    if (pool) pool.stopUnassigned(acquired)
    else host.workers.stopUnassigned(acquired)
    return
  }
  host.workers.stopUnassigned(unarmedPreparedWorker(acquired))
}

async function acquireFreshThread(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  shared: SharedGuestImages,
  pool: ThreadWorkerPool | undefined,
  payload: ThreadLaunchPayload,
  source: WorkerSource,
): Promise<{ readonly admitted: AdmittedThread; readonly acquired: PreparedWorker | Worker }> {
  const epochOpen = () => threadEpochOpen(host, payload, main, shared)
  for (let round = 0; round <= MAX_THREAD_QUOTA_RETRIES; round++) {
    if (!epochOpen()) {
      throw new ProcessError(ProcessErrno.AGAIN, "the thread's process image is gone")
    }
    const admitted = admitWorker(host, main, shared, pool, payload)
    const spare = round === 0 ? pool?.take(source) : undefined
    if (spare) return { admitted, acquired: spare }
    let created: Worker
    try {
      created = createModuleWorker(source)
    } catch (error) {
      const room =
        round < MAX_THREAD_QUOTA_RETRIES && isWorkerQuotaError(error)
          ? host.workers.reclaimWorkerSlot()
          : undefined
      abortUnattachedAdmission(admitted)
      if (!room) throw error
      await room
      continue
    }
    if (!epochOpen()) {
      stopUnclaimedThreadWorker(host, pool, created)
      abortUnattachedAdmission(admitted)
      throw new ProcessError(ProcessErrno.AGAIN, "the thread's process image is gone")
    }
    return { admitted, acquired: created }
  }
  throw new ProcessError(ProcessErrno.AGAIN, "the thread's process image is gone")
}

async function buildThreadImage(
  host: ThreadLaunchHost,
  payload: ThreadLaunchPayload,
  images: ProcessThreadImages,
  onAbort?: (settling: Promise<void>) => void,
): Promise<BuiltThreadImage> {
  const main = host.mainImage(payload.pid, payload.mainImage)
  const shared = main?.sharedGuest
  if (
    !main ||
    !shared?.launch ||
    !main.attachments ||
    main.attachments.retired ||
    main.stopping ||
    shared.sealed ||
    host.workers.isDisposed
  )
    throw new ProcessError(ProcessErrno.AGAIN, "the thread's process image is gone")
  if (
    typeof payload.rooted !== "boolean" ||
    (shared.rooted !== undefined && shared.rooted !== payload.rooted)
  )
    throw new ProcessError(ProcessErrno.INVAL, "missing or conflicting thread namespace")
  shared.rooted = payload.rooted
  const source = shared.launch.worker
  const pool =
    shared.launch[preview1Launch] && !hasHardware(main)
      ? (host.workers.threads ??= new ThreadWorkerPool(
          (error) => host.images.report(error),
          images,
        ))
      : undefined
  shared.threadAttachment ??= (name, thread) => threadAttachment(host, main, name, thread)
  // Nothing is awaited before this, so no two launches take the same idle Worker.
  const reused = pool && reuseWorker(host, main, pool, payload)
  let admitted: AdmittedThread
  let acquired: PreparedWorker | Worker | undefined
  if (reused) {
    admitted = reused
  } else {
    const fresh = await acquireFreshThread(host, main, shared, pool, payload, source)
    admitted = fresh.admitted
    acquired = fresh.acquired
  }
  const { worker, memory, claim, execCompletion, threadPark } = admitted
  const record: ThreadImageRecord = {
    tid: payload.tid,
    startArg: payload.startArg,
    spawnTicket: payload.ticket,
    creator: payload.creator,
    worker,
    threadPark,
    memory,
    claim,
    execCompletion,
    posted: false,
    entered: false,
    started: Promise.withResolvers<boolean>(),
    stopBegan: Promise.withResolvers<void>(),
    over: Promise.withResolvers<void>(),
  }
  worker.thread = record
  shared.workers.add(worker)
  // A Worker that waits for another thread settles this first, when it becomes idle.
  void worker.exited.promise.then(record.over.resolve)
  shared.threads.set(record.tid, record)
  let posted: PostedAttachments
  let key: number
  try {
    // Before the owner attachment: until that binds the spawn, a launch without room can try again.
    record.output = openTerminalOutput(host, main, worker)
    posted = main.attachments.attach({ tid: record.tid })
    // The owner attachment registered the image; without an owner it never launches.
    if (record.ownerImage === undefined)
      throw new ProcessError(ProcessErrno.AGAIN, "the thread's process has no owner")
    key = record.ownerImage
    if (!reused) {
      const target = acquired
      acquired = undefined
      constructWorker(host, main, worker, target)
    }
  } catch (error) {
    if (acquired) stopUnclaimedThreadWorker(host, pool, acquired)
    const settling = abortThreadImage(host, main, record)
    if (settling) onAbort?.(settling)
    if (record.ownerImage !== undefined && noRoom(error))
      throw new ProcessError(ProcessErrno.AGAIN, "no room for a thread the owner already bound")
    throw error
  }
  return {
    key,
    admit: () => {
      publishThreadImage(host, main, record, posted, payload)
      if (!pool) return
      shared.releaseSpare ??= joinPool(main, shared, pool)
      if (!host.workers.holdsFills) pool.fill(source, shared)
    },
    abort: () => abortThreadImage(host, main, record),
    started: record.started.promise,
    stopping: record.stopBegan.promise,
    stopped: record.over.promise,
    workerExited: reused ? undefined : worker.exited.promise,
  }
}

/** The thread's terminal buffer. Ring and order word settle once BOTH reader retirement AND Worker exit are proven. */
function openTerminalOutput(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  { charges }: ThreadWorkerRecord,
): TerminalOutputReader {
  const { reader, settle } = host.terminalOutputs.openTracked(main.identity.rootPid)
  charges.push(settle)
  return reader
}

/** One thread's launch on a Worker, with the buffers the page made for that thread. */
type AdmittedThread = { readonly worker: ThreadWorkerRecord } & ReturnType<
  typeof allocateThreadImageBuffers
>

/** Run the thread on an idle Worker of its process image, if it has one. */
function reuseWorker(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  pool: ThreadWorkerPool,
  payload: ThreadLaunchPayload,
): AdmittedThread | undefined {
  const shared = main.sharedGuest!
  if (!pool.idleOf(shared)) return undefined
  // A refusal here leaves the Worker idle.
  const buffers = allocateThreadImageBuffers(host.threadParks, payload.pid)
  const worker = takeWorker(shared, pool)!
  const prepared = worker.image.handOver()
  worker.image = threadWorkerImage(host, main, payload, buffers)
  constructWorker(host, main, worker, prepared)
  return { worker, ...buffers }
}

/** Admit a new Worker for the thread; `constructWorker` starts it. */
function admitWorker(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  shared: SharedGuestImages,
  pool: ThreadWorkerPool | undefined,
  payload: ThreadLaunchPayload,
): AdmittedThread {
  const { backing } = shared
  const alias = backing.alias(shared.nextWorker++)
  const { ticket, ...buffers } = admitThreadImage(host, main, payload, {
    alias,
    owner: backing.owner,
  })
  const worker: ThreadWorkerRecord = {
    image: threadWorkerImage(host, main, payload, buffers),
    ticket,
    alias,
    provesEnd: pool !== undefined,
    state: ThreadWorkerState.RUNNING,
    launch: 1,
    late: [],
    charges: [],
    mappedBytes: 0,
    earlierBytes: 0,
    failed: false,
    ended: Promise.withResolvers<boolean>(),
    exited: Promise.withResolvers<void>(),
  }
  return { worker, ...buffers }
}

function threadWorkerImage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  { tid }: ThreadLaunchPayload,
  { memory, claim }: Pick<AdmittedThread, "memory" | "claim">,
): WorkerImage {
  return new WorkerImage(
    processStartRecord(main.context),
    memory,
    claim,
    main.context.outcome,
    host.pipes,
    { releasesLost: () => lostImageReleases(host.images, main, tid) },
  )
}

function constructWorker(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  { image, ticket }: ThreadWorkerRecord,
  prepared: PreparedWorker | Worker | undefined,
): void {
  image.construct(
    host.workers,
    main.sharedGuest!.launch!.worker,
    () => ticket.launched(),
    undefined,
    (error) => host.images.report(error),
    prepared,
  )
}

/** Stop speculative loading at revocation. Physical stop joins the same proof. */
function joinPool(main: RuntimeChild, shared: SharedGuestImages, pool: ThreadWorkerPool) {
  const release = pool.join(
    () =>
      !main.stopping &&
      !shared.sealed &&
      !readOutcome(main.context.outcome) &&
      shared.threads.size < MAX_PROCESS_THREADS,
  )
  main.context.registerRevocation(() => {
    // The pool reports refusals, and the main image joins this stop even on failure.
    void release().catch(() => {})
  })
  return release
}

/**
 * Charge the image's alias plan and allocate its control buffers. A refusal of either returns the
 * admission and aborts the alias, which no Worker received.
 */
function admitThreadImage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  payload: ThreadLaunchPayload,
  { alias, owner }: Pick<SharedGuestImages, "alias"> & Pick<SharedGuestImages["backing"], "owner">,
) {
  let ticket: ReturnType<RuntimeReservations["admit"]> | undefined
  try {
    ticket = host.reservations.admit({
      pid: payload.pid,
      executable: main.context.request.executable,
      guest: { kind: "shared-alias", alias, owner },
      group: GroupPlan.NONE,
      connection: true,
      controls: true,
    })
    return { ticket, ...allocateThreadImageBuffers(host.threadParks, payload.pid) }
  } catch (error) {
    ticket?.abort()
    alias.abortBeforeTransfer()
    throw error
  }
}

/** Post the thread image its start: from here its stop is its own return or its process's. */
function publishThreadImage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
  posted: PostedAttachments,
  { startArg, rooted }: ThreadLaunchPayload,
): void {
  const shared = main.sharedGuest!
  const { rootPid, pid } = main.identity
  host.pipeReturns.imageMapped(rootPid, record, pid)
  const owner = posted[AttachmentName.OWNER] as
    | { readonly channel: ProcessOwnerChannel }
    | undefined
  const graphics = posted[AttachmentName.GRAPHICS] as GraphicsConnection | undefined
  const sibling = record.sibling!
  const continuation = buildThreadContinuation(host, main, record, shared)
  const request: RuntimeWorkerRequest = {
    ...shared.launch!.request,
    ...(owner ? { processOwner: owner.channel } : {}),
    ...(graphics ? { graphics } : {}),
    audio: posted.audio,
    media: posted.media,
    hostIdentity: host.hostIdentity,
    bootEpochNs: host.bootEpochNs,
    memoryObservation: record.memory.buffer,
    execCompletion: record.execCompletion,
    controlGrant: record.worker.ticket.control,
    ...claimBootstrapCapabilities(record.claim.buffer, {
      filesystem: sibling,
      runtimeProcess: main.transport,
      outcome: serializeOutcome(main.context.outcome),
    }),
    observation: main.context.observation,
    terminalOutput: record.output!.connection,
    socketLane: host.socketLanes.connectionOf(record.socketLane),
    parkLane: posted[AttachmentName.PARK] as SharedArrayBuffer,
    copyControl: record.threadPark.copyControl,
    exitClaimant: shared.exitClaimant,
    sharedMemory: workerMemory(record.worker),
    threaded: true,
    threadEntry: { tid: record.tid, startArg, rooted, launch: record.worker.launch },
    continuation,
  }
  record.worker.mappedBytes += threadBytes(request)
  const operations = host.enrollOperations(main, record.tid)
  if (operations) record.operationCapture = operations.captureId
  const events: Parameters<WorkerImage["publish"]>[3] = {
    message: (data) => threadMessage(host, main, record, data),
    error: (event) => {
      event.preventDefault()
      const error = event.error ?? new Error(event.message)
      if (record.worker.state === ThreadWorkerState.IDLE)
        return workerFailed(host, main, record.worker, describeError(error))
      // A Wasm start section can select exit before THREAD_STARTED reaches the page.
      const claimant = confirmClaimantCrash(main, record.tid)
      if (!record.entered && !claimant) {
        if (record.worker.state === ThreadWorkerState.STOPPING) return
        host.images.report(new Error(`thread ${record.tid}: ${describeError(error)}`))
        void stopThreadWorker(host, main, record.worker).catch((stopError) =>
          host.images.report(stopError),
        )
        return
      }
      host.processFailed(main, record, error)
    },
    publicationFailed: () => {
      void abortThreadImage(host, main, record)
    },
  }
  const hooks = main.continuation && host.images.continuationHooks?.()
  if (hooks && continuation) {
    const probe = probeFork(
      hooks,
      host.reservations,
      record.worker.image,
      record.threadPark,
      events,
    )
    Object.assign(continuation, { probe })
  }
  record.worker.image.publish(request, undefined, operations, events)
  record.posted = true
  if (sibling.attachGeneration !== undefined) {
    host.pipeReturns.laneMapped(rootPid, sibling.laneId, sibling.attachGeneration, record.worker)
  } else {
    host.pipeReturns.workerRegistered(rootPid, record.worker)
  }
  const allocIds = inheritedAllocationIds(main.transport.resources, sibling.initialPipeMaps)
  if (allocIds.size > 0) {
    host.pipeReturns.workerMappedAllocations(record.worker, allocIds, rootPid)
  }
  host.socketLanes.publish(
    record.socketLane,
    false,
    sibling,
    record.ownerImage,
    host.laneProcess(main.context.pid, main.generation, main.graphics),
    record.threadPark,
  )
}

/** Build continuation metadata and warm/cold companion transport for a secondary thread. */
function buildThreadContinuation(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
  shared: SharedGuestImages,
): RuntimeWorkerRequest["continuation"] {
  if (!main.continuation) return undefined
  const executable = main.context.request.executable
  const module = shared.launch!.request.module
  const image = continuationImageOf(module)
  if (!image || image.lazyOrdinals.length === 0) return { executable }
  const warm = host.companions.getCached(module)
  if (warm) {
    return { executable, lazyOrdinals: image.lazyOrdinals, wholeCompanionModule: warm }
  }
  const responder = new CompanionTransferResponder(
    host.reservations,
    record.threadPark,
    (signal) => {
      const hooks = host.images.continuationHooks?.()
      return host.companions.prepareWhole(module, {
        hook: hooks?.companionSynthesize,
        signal,
        deadlineMs: hooks?.companionDeadlineMs,
      })
    },
  )
  record.companionResponder = responder
  return {
    executable,
    lazyOrdinals: image.lazyOrdinals,
    companionTransfer: responder.sab,
  }
}

/** The process memory for a Worker's first thread, or for a later one. */
function workerMemory({ alias, launch }: ThreadWorkerRecord): WebAssembly.Memory {
  return launch === 1 ? alias.transfer().memory : alias.reuse()
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function threadMessage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
  data: RuntimeWorkerMessage,
): void {
  switch (data.type) {
    case WorkerMessageType.CAPTURE:
      if (main.continuation && record.ownerImage)
        host.images.captured?.(record.ownerImage, data.snapshot)
      return
    case WorkerMessageType.COMPANION_PREPARE:
    case WorkerMessageType.COMPANION_ACK:
    case WorkerMessageType.COMPANION_CANCEL:
      record.companionResponder?.receive(data)
      return
    case WorkerMessageType.THREAD_STARTED:
      record.entered = true
      record.started.resolve(true)
      return
    case WorkerMessageType.THREAD_RETURNED:
      if (data.launch !== record.worker.launch) return
      void threadReturned(host, main, record, data).catch((error) => host.images.report(error))
      return
    case WorkerMessageType.THREAD_ENDED:
      if (data.launch === record.worker.launch) record.worker.ended.resolve(true)
      return
    case WorkerMessageType.IDLE_FAILED:
      workerFailed(host, main, record.worker, data.message)
      return
    case WorkerMessageType.SHARED_CONTROL_ALLOCATION:
      record.worker.mappedBytes += sharedArrayBufferMaxByteLength(data.buffer)
      record.worker.image.controlAllocated(data.buffer, data.meta)
      if (isValidProgramBufferMeta(data.buffer, data.meta)) {
        host.pipeReturns.allocationCreated(
          data.meta.allocationId,
          record.worker,
          main.identity.rootPid,
        )
      }
      return
    case WorkerMessageType.TERMINAL_OUTPUT:
      host.terminalOutputs.service(main.identity.rootPid)
      return
    case WorkerMessageType.OBSERVATION_ERROR:
      host.images.report(new Error(data.message))
      return
    case WORKER_PROCESS_MESSAGE:
      host.processMessage(main, record, data)
      return
    case WorkerMessageType.EXIT:
    case WorkerMessageType.ERROR:
    case WorkerMessageType.CLEANUP_ERROR:
      host.processEnded(main, data)
      return
    // WorkerImage observes lifetime and startup. Siblings share the process outcome,
    // cannot replace it and deliver output through the terminal buffer.
    case WorkerLifetimeType.REPORT:
    case WorkerMessageType.PHASE:
    case WorkerMessageType.IMAGE_PRELOADED:
    case WorkerMessageType.DEFAULT_SIGNAL:
    case WorkerMessageType.PAUSE_FORK:
    case WorkerMessageType.SLEEP_ELIGIBLE:
    case WorkerMessageType.SLEEP_REFUSED:
    case WorkerMessageType.SLEEP_CAPTURE:
    case WorkerMessageType.SLEEP_EXITED:
    case WorkerMessageType.WAKE_READY:
    case WorkerMessageType.WAKE_FAILED:
    case WorkerMessageType.RESTORE_READY:
    case WorkerMessageType.RESTORE_FAILED:
    case WorkerMessageType.EXEC_UNWOUND:
    case OutputStream.STDOUT:
    case OutputStream.STDERR:
      return
  }
}

/**
 * The provider of `name` for a secondary thread of `main`'s process: its own park lane, wait
 * registration, socket lane, filesystem sibling lane and owner request area.
 */
function threadAttachment(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  name: string,
  thread: AttachedThread,
): ThreadAttachmentProvider {
  const record = main.sharedGuest?.threads.get(thread.tid)
  if (!record) throw new ProcessError(ProcessErrno.AGAIN, "thread image is not being launched")
  const report = (error: unknown) => host.images.report(error)
  const pid = main.context.pid
  switch (name) {
    case AttachmentName.PARK:
      return parkAttachment(record.threadPark, (view) => host.registerPark(pid, view), true)
    case AttachmentName.WAIT: {
      const wait = waitAttachment(
        record.threadPark.sab,
        () => main.sharedGuest?.memory?.buffer,
        report,
      )
      record.wakeSignalWait = wait.wakeSignal
      return wait
    }
    case AttachmentName.SOCKET:
      return socketAttachment(host.socketLanes, () => {
        record.socketLane = host.socketLanes.prepare(
          main.sharedGuest!.launch!,
          main.transport,
          main.filesystem,
        )
        return record.socketLane
      })
    case AttachmentName.FS:
      return filesystemAttachment(siblingLane(host, main, record), report)
    case AttachmentName.OWNER:
      return ownerAttachment({
        register: () => registerThreadOwner(host, main, record),
        retire: (key) => host.images.retireProcessOwnerImage(key),
        stopped: (key, proven) => host.images.processOwnerImageStopped(key, proven),
        ended: (key) => {
          host.images.processOwnerImageStopSettled(key)
          host.images.notifyExecutionStopped(key)
        },
        onUnpostedRetire: (settled) => {
          record.ownerRetire ??= settled
        },
      })
    default:
      throw new ProcessError(ProcessErrno.AGAIN, `no thread attachment ${name}`)
  }
}

/** Resolve against this epoch only. Local thread numbers can collide with public task IDs. */
function creatorLane(main: RuntimeChild, key: number) {
  const shared = main.sharedGuest!
  if (main.ownerImage === key && shared.mainAttachGeneration !== undefined)
    return { laneId: main.filesystem.laneId, generation: shared.mainAttachGeneration }
  for (const thread of shared.threads.values()) {
    if (thread.ownerImage !== key || thread.worker.state !== ThreadWorkerState.RUNNING) continue
    const lane = thread.sibling
    if (lane?.attachGeneration !== undefined)
      return { laneId: lane.laneId, generation: lane.attachGeneration }
  }
  throw new ProcessError(ProcessErrno.AGAIN, "the thread's creator has no current filesystem lane")
}

/** A sibling shares its context. Only its lane is revoked, then unpinned after proof. */
function siblingLane(host: ThreadLaunchHost, main: RuntimeChild, record: ThreadImageRecord) {
  const filesystem = host.filesystem
  return {
    connect: () => {
      if (!filesystem.connectSibling || !filesystem.endLane)
        throw new ProcessError(ProcessErrno.AGAIN, "filesystem has no sibling lanes")
      const creator = creatorLane(main, record.creator)
      record.sibling = filesystem.connectSibling(
        main.filesystem,
        record.threadPark.vfsHold(),
        creator,
      )
      return record.sibling
    },
    revoke: () => {
      if (!record.posted || !record.sibling) return
      closeStopAdmission(record.claim)
      const revoked = filesystem.revokeLane?.(record.sibling)
      return main.replacing && revoked ? settleExecLane(main, revoked) : revoked
    },
    stopped: (proven: boolean) => {
      if (record.posted || !proven || !record.sibling) return
      const settled = filesystem.endLane!(record.sibling).then((unmapped) => unmapped())
      settled.catch(() => {}) // A kernel that can't answer reports that itself.
    },
  }
}

/** Bind the spawn's reservation to this image with its own request area and park lane. */
function registerThreadOwner(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
) {
  const mainImage = main.ownerImage
  if (mainImage === undefined) return undefined
  const owner = registerOwnerWithThreadPark(record.threadPark, (extra) =>
    host.images.processOwnerImage(main.transport, record.sibling ?? main.filesystem, {
      ...extra,
      claim: record.claim,
      thread: { mainImage, ticket: record.spawnTicket, parkLane: record.threadPark.sab },
    }),
  )
  if (!owner) return undefined
  record.ownerImage = owner.key
  // A child the thread spawns takes the process's record, as one main spawns does.
  host.egress.acceptImage(owner.key, main.identity.pid)
  return owner
}
