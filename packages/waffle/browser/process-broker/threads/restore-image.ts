import type { RestoreRegistration } from "../../../proc/owner/service-messages.js"
import {
  ProcessErrno,
  ProcessError,
  type ProcessContext,
  type ProcessHandle,
} from "../../../proc/types.js"
import type { RuntimeWorkerMessage } from "../../worker.js"
import type { WorkerLaunchOptions } from "../contracts.js"
import type { ImageHost, ImageLaunch, RuntimeChild } from "../image-records.js"
import type { MappedDirectories } from "../mapped-directories.js"
import type { ProcessEgress } from "../network-egress.js"
import type { PipeReturns } from "../pipes/returns.js"
import type { HeldLifetimes } from "../retirement/held-lifetimes.js"
import { DetachWitness } from "./attachments.js"
import { isMainSpareEligible, type MainImage, type MainImageLauncher } from "./main-launch.js"
import { revokeMainAttachments } from "./main-revocation.js"
import { abandonSharedGuest, bindSharedGuest, type SharedMemoryHost } from "./shared-memory.js"
import { ThreadWorkerState } from "./worker-record.js"
import type { AcquireWorkerOptions, ReadyWorkerPool } from "../worker-pool.js"
import type { WorkerAdmissions } from "../worker-plan.js"
import type { RestoreLaunch, RestoringWorker } from "../continuation/launch.js"

export interface RestoreImageHost {
  readonly main: MainImageLauncher
  readonly admissions: WorkerAdmissions
  readonly workers: ReadyWorkerPool
  readonly sharedGuests: SharedMemoryHost
  readonly pipeReturns: PipeReturns
  readonly lifetimes: HeldLifetimes
  readonly directories: MappedDirectories
  readonly egress: ProcessEgress
  readonly host: ImageHost
  readonly detachAttachments: (child: MainImage, witness: DetachWitness) => void
  readonly settleUnmapping: (child: MainImage) => Promise<void> | undefined
  readonly stopUnproven: (child: MainImage) => void
  readonly installImage: (
    main: MainImage,
    context: ProcessContext,
    launch: ImageLaunch,
    egress?: RestoreLaunch["egress"],
  ) => { child: RuntimeChild; handle: ProcessHandle }
  readonly acceptAdapter: (
    pid: number,
    generation: number,
    handle: ProcessHandle,
  ) => ProcessHandle | undefined
  readonly track: (child: RuntimeChild) => void
  readonly childMessage: (
    child: RuntimeChild,
    options: WorkerLaunchOptions,
    data: RuntimeWorkerMessage,
  ) => void
  readonly childError: (child: RuntimeChild, event: ErrorEvent) => void
}

/** Keep the owner alive to unwind hidden children before closing its kernel lane.
 * An image can be between the reserve reply and finish, with no request to join. */
export function retireContinuationParents(
  children: Iterable<RuntimeChild>,
  retireProcessOwnerImage: (ownerImage: number) => Promise<void> | undefined,
): Promise<void> | undefined {
  const pending: Promise<void>[] = []
  for (const child of children) {
    if (!child.continuation || !child.ownerImage) continue
    const settled = retireProcessOwnerImage(child.ownerImage)
    if (settled) pending.push(settled)
  }
  if (pending.length) return Promise.all(pending).then(() => {})
}

export function findRestoreParent(
  children: ReadonlyMap<number, RuntimeChild>,
  { parentPid: pid, sourceImage, generation, threaded }: RestoreRegistration["attempt"],
): RuntimeChild {
  const parent = children.get(pid)
  const entry = threaded?.entry
  const thread = entry && parent?.sharedGuest?.threads.get(entry.tid)
  const current = entry ? thread?.ownerImage : parent?.ownerImage
  if (
    !parent?.continuation ||
    current !== sourceImage ||
    (entry &&
      (thread?.startArg !== entry.startArg || thread.worker.state !== ThreadWorkerState.RUNNING)) ||
    Boolean(parent.sharedGuest) !== Boolean(threaded) ||
    parent.generation !== generation
  )
    throw new ProcessError(ProcessErrno.SRCH, "fork: no prepared parent")
  return parent
}

type ConstructHost = Pick<RestoreImageHost, "main" | "workers" | "host">

function restoreWorker(
  { main: launcher, workers, host }: ConstructHost,
  main: MainImage,
  options: WorkerLaunchOptions,
  isAlive?: () => boolean,
): AcquireWorkerOptions<void> {
  return {
    tryMainSpare: isMainSpareEligible(options, main.sharedGuest, undefined, workers.speculatesMain),
    isAlive: () => !host.suspended() && (isAlive?.() ?? true),
    claim: (worker) => launcher.construct(main, options, undefined, worker),
  }
}

function constructRestoreImage(
  deps: ConstructHost,
  main: MainImage,
  options: WorkerLaunchOptions,
  isAlive?: () => boolean,
): void | Promise<void> {
  const acquired = deps.workers.acquireFor(
    options.worker,
    restoreWorker(deps, main, options, isAlive),
  )
  if (acquired && "then" in acquired) return acquired.then(() => {})
}

/** A wake tries again after a refusal, so it does not wait for a Worker that may never leave. */
export function constructWakeImage(
  deps: ConstructHost,
  main: MainImage,
  options: WorkerLaunchOptions,
): void {
  deps.workers.acquireNow(options.worker, restoreWorker(deps, main, options))
}

async function abortRestoreImage(deps: RestoreImageHost, main: MainImage): Promise<void> {
  main.companionResponder?.close()
  main.continuationPin?.release()
  const worker = main.workerImage!
  const shared = main.sharedGuest
  if (shared) {
    shared.backing.seal("exit")
    shared.sealed = true
  }
  worker.retireUnstarted()
  main.threadPark!.wake()
  main.output?.retire()
  if (!worker.acquired) {
    main.ticket!.abort()
    if (shared) abandonSharedGuest(deps.sharedGuests, shared)
  }
  const releases = await Promise.allSettled([
    revokeMainAttachments(main),
    main.notifications?.dispose(),
    worker.acquired ? undefined : shared?.retiring,
  ])
  if (!worker.posted) {
    deps.detachAttachments(main, DetachWitness.UNPOSTED)
    main.imageControls?.releaseUnposted()
    main.imageControls = undefined
    main.settleOutput?.(true)
    main.settleOutput = undefined
    main.notificationHold?.abortUnposted()
    main.notificationHold = undefined
    deps.pipeReturns.workerExited(main.physicalWorker, true)
  }
  try {
    await worker.terminate(true, undefined, () => {})
    // Logical rollback can finish while the host is still proving this Worker's exit.
    void deps.settleUnmapping(main)
  } catch (error) {
    worker.stopFailed([error])
    shared?.backing.fail(error)
    deps.directories.stopped(main.identity.directory, main.directoryToken, false)
    deps.stopUnproven(main)
    deps.host.report(error)
  }
  const failed = releases.find((result) => result.status === "rejected")
  if (failed) throw failed.reason
}

export function prepareRestoreImage(
  launch: RestoreLaunch,
  deps: RestoreImageHost,
): RestoringWorker {
  const { egress } = launch
  const { main, options, admission, control, posted } = deps.main.prepareRestore(
    launch,
    deps.admissions,
    (image) => {
      image.companionResponder?.close()
      image.continuationPin?.release()
      deps.detachAttachments(image, DetachWitness.UNPOSTED)
      deps.lifetimes.workerStopped(image.transport.lifetime, true)
      deps.directories.stopped(image.identity.directory, image.directoryToken, true)
      deps.pipeReturns.imageStopped(image.identity.rootPid, image.directoryToken)
    },
  )
  return {
    main,
    control,
    construct: (isAlive) => constructRestoreImage(deps, main, options, isAlive),
    post: (source, events) =>
      deps.main.publish(main, options, admission, posted, events, undefined, source),
    abort: () => abortRestoreImage(deps, main),
    adopt: (context, events) => {
      const { child, handle: worker } = deps.installImage(main, context, {}, egress)
      const handle = deps.acceptAdapter(context.pid, context.generation, worker)!
      if (child.sharedGuest) bindSharedGuest(context, child.sharedGuest, options)
      child.workerImage!.adopt(context.outcome)
      deps.track(child)
      deps.egress.acceptImage(child.ownerImage!, context.pid)
      deps.host.watch()
      events(
        (data) => deps.childMessage(child, options, data),
        (event) => deps.childError(child, event),
      )
      return handle
    },
  }
}
